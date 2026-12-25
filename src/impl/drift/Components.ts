import { ComponentSet, SourceComponent } from '@salesforce/source-deploy-retrieve';
import { ApexLexer, ApexParserFactory, ThrowingErrorListener } from '@apexdevtools/apex-parser';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import { createTwoFilesPatch, FILE_HEADERS_ONLY } from 'diff';

export const supportedTypes = [
    'ApexClass', 'ApexTrigger', 'ApexPage', 'ApexComponent', 'LightningComponentBundle', 'AuraDefinitionBundle',
    'CustomField', 'ValidationRule', 'Flow', 'CustomMetadata', 'PermissionSet',
];

export interface Member {
    type: string;
    fullName: string;
}

export interface Snapshot extends Member {
    files: Map<string, { hash: string; path: string }>;
    strict: boolean;
}

export type FileDiff = { file: string; patch: string } | { file: string; omitted: string };

export const key = ({ type, fullName }: Member) => `${type}:${fullName}`;

const parser = new XMLParser({
    ignoreAttributes: false,
    ignoreDeclaration: true,
    parseTagValue: false,
    trimValues: false,
});
const builder = new XMLBuilder({ ignoreAttributes: false, format: true });

// Keep meaningful text, attributes and ordered collections (e.g. picklist values and Flow rules).
function canonical(value: unknown, unordered: boolean): unknown {
    if (Array.isArray(value)) {
        const entries = value.map(item => canonical(item, unordered));
        return unordered ? entries.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : entries;
    }
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value)
        .filter(([name, text]) => !(name === '#text' && !String(text).trim()))
        .filter(([name, text]) => !(name === '@_xmlns' && text === 'http://soap.sforce.com/2006/04/metadata'))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, item]) => [name, canonical(item, unordered)]));
}

function isApexSource(file: string, type: string): boolean {
    return (type === 'ApexClass' && file.endsWith('.cls')) || (type === 'ApexTrigger' && file.endsWith('.trigger'));
}

function normalizeApex(source: string, keepIndent = false): string {
    const lines = source.split('\n');
    // Join lines inside each literal before trimming so its whitespace remains data.
    if (source.includes("'''")) {
        const lexer = ApexParserFactory.createLexer(source);
        lexer.addErrorListener(ThrowingErrorListener.INSTANCE);
        try {
            for (let token = lexer.nextToken(); token.type !== ApexLexer.EOF; token = lexer.nextToken()) {
                if (token.type !== ApexLexer.MultilineStringLiteral) continue;
                const start = token.line - 1;
                const end = lexer.line - 1;
                lines[end] = lines.slice(start, end + 1).join('\n');
                lines.fill('', start, end);
            }
        } catch {
            // If the lexer cannot identify literals safely, keep the original text.
            return source;
        }
    }
    return lines.map(line => keepIndent ? line.trimEnd() : line.trim()).filter(Boolean).join('\n') + '\n';
}

const textExtensions = new Map([
    ['LightningComponentBundle', ['.js', '.html', '.css']],
    ['AuraDefinitionBundle', ['.app', '.cmp', '.evt', '.intf', '.auradoc', '.design', '.js', '.css', '.svg']],
    ['ApexPage', ['.page']],
    ['ApexComponent', ['.component']],
]);

const fieldFalseDefaults = [
    'deprecated', 'externalId', 'trackHistory', 'trackFeedHistory', 'trackTrending',
    'required', 'unique', 'caseSensitive',
];
const externalAndEventFalseDefaults = [
    ...fieldFalseDefaults, 'isFilteringDisabled', 'isNameField', 'isSortingDisabled',
];

type XmlNode = Record<string, unknown>;

// fast-xml-parser represents a single element as an object, repeated elements as an array.
function elements(value: unknown): XmlNode[] {
    return (Array.isArray(value) ? value : [value]).filter(item => item && typeof item === 'object');
}

const defaultScreenStyle = { verticalAlignment: { stringValue: 'top' }, width: { stringValue: '12' } };

function normalizeScreenFields(fields: unknown) {
    for (const field of elements(fields)) {
        // Only the complete default block is redundant. Keep extra settings and dynamic references.
        if (isDeepStrictEqual(canonical(field.styleProperties, false), defaultScreenStyle)) {
            delete field.styleProperties;
        }
        if (field.fields) normalizeScreenFields(field.fields);
    }
}

// These top-level Flow definitions are referenced by name. Keep each complete node
// together and preserve all nested ordering (especially rules and assignment items).
function sortFlowDefinitions(flow: XmlNode) {
    for (const key of ['variables', 'formulas', 'constants', 'actionCalls', 'assignments', 'recordLookups']) {
        const entries = flow[key];
        if (!Array.isArray(entries) || entries.length < 2) continue;
        const names = entries.map(entry => entry?.name);
        if (names.some(name => typeof name !== 'string' || !name.trim()) || new Set(names).size !== names.length) continue;
        entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    }
}

function normalizeMetadata(root: XmlNode, type: string, fullName: string) {
    if (!root || typeof root !== 'object') return;
    if (type === 'CustomField') {
        const flags = /^[^.]+__(?:x|e)\./i.test(fullName) ? externalAndEventFalseDefaults : fieldFalseDefaults;
        for (const flag of flags) {
            if (root[flag] === 'false') delete root[flag];
        }
        if (root.type === 'Lookup' && root.required !== 'true' && root.deleteConstraint === 'SetNull') {
            delete root.deleteConstraint;
        }
        // A field alone cannot establish whether this is the primary side of a junction.
        // Preserve relationshipOrder, including zero.
        if (root.type === 'MasterDetail' && root.writeRequiresMasterRead === 'false') {
            delete root.writeRequiresMasterRead;
        }
    } else if (type === 'ApexClass') {
        if (root.status === 'Active') delete root.status;
    } else if (type === 'Flow') {
        sortFlowDefinitions(root);
        for (const screen of elements(root.screens)) normalizeScreenFields(screen.fields);
        if (root.areMetricsLoggedToDataCloud === 'false') delete root.areMetricsLoggedToDataCloud;
    } else if (type === 'PermissionSet') {
        if (root.hasActivationRequired === 'false') delete root.hasActivationRequired;
        for (const entry of elements(root.objectPermissions)) {
            if (entry.viewAllFields === 'false') delete entry.viewAllFields;
        }
    }
}

function readSource(file: string, { type, fullName, strict }: Snapshot, forDisplay = false): string {
    const source = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (file.endsWith('-meta.xml')) {
        if (XMLValidator.validate(source) !== true) throw new Error(`Invalid metadata XML in ${path.basename(file)}`);
        const xml = parser.parse(source);
        if (!strict) normalizeMetadata(xml[type], type, fullName);
        const normalized = canonical(xml, type === 'PermissionSet' || type === 'CustomMetadata');
        return forDisplay ? builder.build(normalized) : JSON.stringify(normalized);
    }
    if (!strict && textExtensions.get(type)?.includes(path.extname(file))) {
        // Salesforce can remove terminal newlines. Use one LF for readable unified diffs.
        let end = source.length;
        while (end && source[end - 1] === '\n') end--;
        return end ? source.slice(0, end) + '\n' : '';
    }
    return source;
}

function snapshot(component: SourceComponent, strict: boolean): Snapshot {
    const type = component.type.name;
    const item: Snapshot = { type, fullName: component.fullName, files: new Map(), strict };
    const bundle = component.content && statSync(component.content).isDirectory();
    const paths = component.walkContent();
    if (component.xml) paths.push(component.xml);
    for (const file of new Set(paths)) {
        const name = bundle ? path.relative(component.content, file).split(path.sep).join('/') : path.basename(file);
        const source = readSource(file, item);
        const hash = createHash('sha256').update(isApexSource(file, type) ? normalizeApex(source) : source).digest('hex');
        item.files.set(name, { hash, path: file });
    }
    if (!item.files.size) throw new Error(`No source files for ${type} ${component.fullName}`);
    return item;
}

export function snapshots(set: ComponentSet, types: string[], strict = false): Map<string, Snapshot> {
    const result = new Map<string, Snapshot>();
    for (const component of set.getSourceComponents()) {
        // Object children may be returned separately or under a CustomObject parent.
        const members = component.type.name === 'CustomObject' ? component.getChildren() : [component];
        for (const member of members) {
            if (!types.includes(member.type.name)) continue;
            const item = snapshot(member, strict);
            const id = key(item);
            const existing = result.get(id);
            if (existing && changedFiles(existing, item).length) throw new Error(`Conflicting source files for ${id}`);
            result.set(id, item);
        }
    }
    return result;
}

export function changedFiles(expected: Snapshot, actual: Snapshot): string[] {
    const names = new Set([...expected.files.keys(), ...actual.files.keys()]);
    return [...names].filter(name => expected.files.get(name)?.hash !== actual.files.get(name)?.hash).sort();
}

// Read source again only for changed files, while the temporary directories still exist.
export function fileDiff(expected: Snapshot, actual: Snapshot, file: string): FileDiff {
    const before = expected.files.get(file);
    const after = actual.files.get(file);
    try {
        const installed = before ? readSource(before.path, expected, true) : '';
        const org = after ? readSource(after.path, actual, true) : '';
        const apex = isApexSource(file, expected.type);
        // jsdiff can retain indentation for display, but its line trimming also affects literal content.
        const keepIndent = apex && !installed.includes("'''") && !org.includes("'''");
        const patch = createTwoFilesPatch(
            before ? `installed/${file}` : '/dev/null', after ? `org/${file}` : '/dev/null',
            apex && before ? normalizeApex(installed, keepIndent) : installed,
            apex && after ? normalizeApex(org, keepIndent) : org,
            undefined, undefined, { headerOptions: FILE_HEADERS_ONLY, context: 3, maxEditLength: 2000, ignoreWhitespace: keepIndent }
        );
        if (patch === undefined || Buffer.byteLength(patch) > 65536) {
            return { file, omitted: 'Diff exceeds 2,000 edited lines or 64 KiB.' };
        }
        return { file, patch };
    } catch {
        // A display failure must not discard a confirmed finding or reveal temporary paths.
        return { file, omitted: 'Could not render the file diff.' };
    }
}
