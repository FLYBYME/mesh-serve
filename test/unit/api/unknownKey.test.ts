import { describe, expect, it } from 'vitest';
import { closestKey, keysTaken, unknownKeyProblem } from '../../../src/api/methods/unknownKey.js';

const itemCreate = {
    type: 'object',
    properties: { board: { type: 'string' }, title: { type: 'string' }, parent: { type: 'string' }, include: { type: 'array' }, watchers: { type: 'array' } },
    required: ['board', 'title'],
    additionalProperties: false,
};

describe('unknownKeyProblem: a call over the api refuses a key it does not take (SUR-180)', () => {
    it('refuses the key LAB-16 lost, naming the one meant and every one taken', () => {
        expect(unknownKeyProblem('board.item_create', { board: 'LAB', title: 'x', includes: [] }, itemCreate))
            .toBe('No `includes` (did you mean `include`?) on board.item_create. It takes: board, title, parent, include, watchers.');
    });

    it('names every unknown key, with a guess only when one is close', () => {
        expect(unknownKeyProblem('board.item_create', { board: 'LAB', titel: 'x', colour: 'red' }, itemCreate))
            .toBe('No `titel` (did you mean `title`?), `colour` on board.item_create. It takes: board, title, parent, include, watchers.');
    });

    it('lets through what the call takes, and the route\'s own path parameters', () => {
        expect(unknownKeyProblem('board.item_create', { board: 'LAB', title: 'x', include: [] }, itemCreate)).toBeUndefined();
        expect(unknownKeyProblem('repo.get', { id: 'r1' }, { type: 'object', properties: {}, additionalProperties: false }, ['id'])).toBeUndefined();
    });

    it('leaves alone an input that takes any key, or one with no schema', () => {
        expect(unknownKeyProblem('infer.chat.complete', { model: 'm', anything: 1 }, { type: 'object', properties: { model: {} }, additionalProperties: true })).toBeUndefined();
        expect(unknownKeyProblem('x.y', { anything: 1 }, { type: 'object', properties: { a: {} } })).toBeUndefined();
        expect(unknownKeyProblem('x.y', { anything: 1 }, undefined)).toBeUndefined();
    });

    it('says when a call takes nothing at all', () => {
        expect(unknownKeyProblem('board.organization', { org: 'x' }, { type: 'object', properties: {}, additionalProperties: false }))
            .toBe('No `org` on board.organization. It takes no input.');
    });
});

describe('keysTaken', () => {
    it('takes a union\'s keys from all of its options, and nothing closed when one option is open', () => {
        const a = { type: 'object', properties: { zone: {}, name: {} }, additionalProperties: false };
        const b = { type: 'object', properties: { zone: {}, records: {} }, additionalProperties: false };

        expect([...(keysTaken({ anyOf: [a, b] }) ?? [])].sort()).toEqual(['name', 'records', 'zone']);
        expect(keysTaken({ anyOf: [a, { type: 'object', additionalProperties: true }] })).toBeUndefined();
    });
});

describe('closestKey', () => {
    it('finds a plural, a typo and a case slip, and nothing for a word far from all', () => {
        expect(closestKey('items', ['item', 'board'])).toBe('item');
        expect(closestKey('desciption', ['description', 'title'])).toBe('description');
        expect(closestKey('Title', ['title'])).toBe('title');
        expect(closestKey('colour', ['board', 'title'])).toBeUndefined();
    });
});
