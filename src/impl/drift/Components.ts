import { ComponentSet, SourceComponent } from '@salesforce/source-deploy-retrieve';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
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

function normalizedSource(file: string, type: string, forDisplay = false): string {
    const source = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (file.endsWith('-meta.xml')) {
        if (XMLValidator.validate(source) !== true) throw new Error(`Invalid metadata XML in ${path.basename(file)}`);
        const xml = parser.parse(source);
        // Salesforce can add or omit these top-level field flags when they are false.
        if (type === 'CustomField' && xml.CustomField) {
            for (const flag of ['deprecated', 'externalId']) {
                if (xml.CustomField[flag] === 'false') delete xml.CustomField[flag];
            }
        }
        const normalized = canonical(xml, type === 'PermissionSet' || type === 'CustomMetadata');
        return forDisplay ? builder.build(normalized) : JSON.stringify(normalized);
    }
    if (type === 'ApexClass' && file.endsWith('.cls')) return source.trimEnd() + '\n';
    return source;
}

function snapshot(component: SourceComponent): Snapshot {
    const type = component.type.name;
    const files: Snapshot['files'] = new Map();
    const bundle = component.content && statSync(component.content).isDirectory();
    const paths = component.walkContent();
    if (component.xml) paths.push(component.xml);
    for (const file of new Set(paths)) {
        const name = bundle ? path.relative(component.content, file).split(path.sep).join('/') : path.basename(file);
        const hash = createHash('sha256').update(normalizedSource(file, type)).digest('hex');
        files.set(name, { hash, path: file });
    }
    if (!files.size) throw new Error(`No source files for ${type} ${component.fullName}`);
    return { type, fullName: component.fullName, files };
}

export function snapshots(set: ComponentSet, types: string[]): Map<string, Snapshot> {
    const result = new Map<string, Snapshot>();
    for (const component of set.getSourceComponents()) {
        // Object children may be returned separately or under a CustomObject parent.
        const members = component.type.name === 'CustomObject' ? component.getChildren() : [component];
        for (const member of members) {
            if (!types.includes(member.type.name)) continue;
            const item = snapshot(member);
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
        const patch = createTwoFilesPatch(
            before ? `installed/${file}` : '/dev/null', after ? `org/${file}` : '/dev/null',
            before ? normalizedSource(before.path, expected.type, true) : '',
            after ? normalizedSource(after.path, actual.type, true) : '',
            undefined, undefined, { headerOptions: FILE_HEADERS_ONLY, context: 3, maxEditLength: 2000 }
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
