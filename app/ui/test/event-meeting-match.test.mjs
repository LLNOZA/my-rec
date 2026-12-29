import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findLinkedEvent, matchEventMeetings } from '../src/eventMeetingMatch.ts';
const event = (extra = {}) => ({ id: 'event', calendarId: 'cal', uid: 'series', recurring: true, title: 'Review', start: '2026-12-12T01:00:00Z', end: '2026-12-12T02:00:00Z', url: 'https://example.invalid/meeting', ...extra });
const meeting = (extra = {}) => ({ id: 'row', meetingId: 'recording', title: 'Review', start: '2026-12-12T01:01:00Z', ...extra });
test('series UID alone never links a different occurrence', () => {
 const e = event();
 assert.equal(matchEventMeetings([meeting({ link: { uid: e.uid, start: '2026-12-05T01:00:00Z' } })], [e]).size, 0);
 assert.equal(matchEventMeetings([meeting({ link: { uid: e.uid } })], [e]).size, 0);
});
test('explicit occurrence links accept legacy IDs and equivalent timestamps', () => {
 const e = event();
 const m = meeting({ link: { id: e.id, start: '2026-12-12T10:00:00+09:00', end: e.end } });
 assert.equal(matchEventMeetings([m], [e]).get(e), m);
 const old = event({ recurring: false });
 assert.equal(matchEventMeetings([meeting({ link: { id: old.id } })], [old]).size, 1);
});
test('time alone, detached links, overlapping events and multiple recordings stay unlinked', () => {
 const e = event();
 assert.equal(matchEventMeetings([meeting({ title: 'Other' })], [e]).size, 0);
 assert.equal(matchEventMeetings([meeting({ link: { detached: true } })], [e]).size, 0);
 assert.equal(matchEventMeetings([meeting()], [e, event({ id: 'other', uid: 'other' })]).size, 0);
 assert.equal(matchEventMeetings([meeting(), meeting({ id: 'second', meetingId: 'second' })], [e]).size, 0);
});
test('cross-calendar ID aliases are restricted to the same occurrence', () => {
 const e = event();
 const copy = event({ id: 'alias', calendarId: 'other' });
 const m = meeting({ link: { id: 'alias', calendarId: 'other', start: e.start } });
 assert.equal(matchEventMeetings([m], [e], [e, copy]).get(e), m);
 assert.equal(matchEventMeetings([m], [event({ start: '2026-12-19T01:00:00Z' })], [e, copy]).size, 0);
});

test('legacy recurring ID links use the recording occurrence, never another week', () => {
 const e = event();
 const m = meeting({ link: { id: e.id } });
 assert.equal(matchEventMeetings([m], [e]).get(e), m);
 const next = event({ start: '2026-12-19T01:00:00Z', end: '2026-12-19T02:00:00Z' });
 assert.equal(matchEventMeetings([m], [next]).size, 0);
});
test('findLinkedEvent: only the same occurrence of a series; a moved single event is still found', () => {
 const a = event(), b = event({ start: '2026-12-13T01:00:00Z', end: '2026-12-13T02:00:00Z' });
 assert.equal(findLinkedEvent([b, a], { uid: 'series', start: a.start }), a);
 assert.equal(findLinkedEvent([b], { uid: 'series', start: a.start }), null);
 const one = event({ id: 'one', uid: 'one', recurring: false, start: '2026-12-12T05:00:00Z' });
 assert.equal(findLinkedEvent([a, one], { id: 'one', start: a.start }), one);
 assert.equal(findLinkedEvent([a], { uid: 'series', start: a.start, detached: true }), null);
 const copy = event({ calendarId: 'mine' });
 assert.equal(findLinkedEvent([a, copy], { uid: 'series', start: a.start, calendarId: 'mine' }), copy);
 assert.equal(findLinkedEvent([a], { start: a.start }), null);
});
