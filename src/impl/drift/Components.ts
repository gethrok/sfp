import { ComponentSet, SourceComponent } from '@salesforce/source-deploy-retrieve';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

export const supportedTypes = [
    'ApexClass', 'ApexTrigger', 'ApexPage', 'ApexComponent', 'LightningComponentBundle', 'AuraDefinitionBundle',
    'CustomField', 'ValidationRule', 'Flow', 'CustomMetadata', 'PermissionSet',
];

export interface Member {
    type: string;
    fullName: string;
}

export interface Snapshot extends Member {
    files: Map<string, string>;
}

export const key = ({ type, fullName }: Member) => `${type}:${fullName}`;

const parser = new XMLParser({
    ignoreAttributes: false,
    ignoreDeclaration: true,
    parseTagValue: false,
    trimValues: false,
});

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

function fingerprint(file: string, type: string): string {
    let source = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (file.endsWith('-meta.xml')) {
        if (XMLValidator.validate(source) !== true) throw new Error(`Invalid metadata XML in ${path.basename(file)}`);
        source = JSON.stringify(canonical(parser.parse(source), type === 'PermissionSet' || type === 'CustomMetadata'));
    }
    return createHash('sha256').update(source).digest('hex');
}

function snapshot(component: SourceComponent): Snapshot {
    const type = component.type.name;
    const files = new Map<string, string>();
    const bundle = component.content && statSync(component.content).isDirectory();
    const paths = component.walkContent();
    if (component.xml) paths.push(component.xml);
    for (const file of new Set(paths)) {
        const name = bundle ? path.relative(component.content, file).split(path.sep).join('/') : path.basename(file);
        files.set(name, fingerprint(file, type));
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
    return [...names].filter(name => expected.files.get(name) !== actual.files.get(name)).sort();
}
