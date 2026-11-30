import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv } from '../src/sources/csv.js';

test('parses quoted fields, doubled quotes and embedded newlines', () => {
  const rows = parseCsv('a,b,c\n"x, y","say ""hi""","line1\nline2"\n');
  assert.deepEqual(rows, [
    ['a', 'b', 'c'],
    ['x, y', 'say "hi"', 'line1\nline2'],
  ]);
});

test('handles CRLF, a BOM, empty fields and blank lines', () => {
  const rows = parseCsv('﻿a,b\r\n1,\r\n\r\n,2');
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['1', ''],
    ['', '2'],
  ]);
});

test('a quote inside an unquoted field is a plain character', async () => {
  const { parseCsv } = await import('../src/sources/csv.js');
  assert.deepEqual(parseCsv('a,b,c\n1,Ecran 5" pouces,3\n4,5,6\n'), [
    ['a', 'b', 'c'],
    ['1', 'Ecran 5" pouces', '3'],
    ['4', '5', '6'],
  ]);
  assert.deepEqual(parseCsv('"x, y","a ""b"""\n'), [['x, y', 'a "b"']], 'quoted fields as before');
});
