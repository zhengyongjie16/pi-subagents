import { expect, test } from 'bun:test';
import type { Theme } from '@earendil-works/pi-coding-agent';
import {
  backgroundAnsi,
  foregroundAnsi,
  parseColor,
  styleText,
  visibleWidth,
} from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';
import {
  paintAgentLine,
  renderAgentBadge,
  resolveAgentColor,
  sanitizeAgentText,
} from '../src/color.js';

test('accepts named or six-digit colors and falls back for invalid configuration', () => {
  const blue = resolveAgentColor('blue');
  expect(blue).toMatch(/^#[0-9A-F]{6}$/);
  expect(resolveAgentColor(' BLUE ')).toBe(blue);
  expect(resolveAgentColor(' #ab12cd ')).toBe('#AB12CD');
  expect(resolveAgentColor('#123')).toBeUndefined();
  expect(resolveAgentColor({ color: 'blue' })).toBeUndefined();
  expect(renderAgentBadge('worker', undefined, 'invalid')).toBe('worker');
});

test('chooses the badge foreground against the displayed terminal color', () => {
  const color = '#007777';
  const truecolor = renderAgentBadge('worker', undefined, color);
  const indexed = renderAgentBadge('worker', { getColorMode: () => '256color' } as Theme, color);

  expect(truecolor).toContain(foregroundAnsi(parseColor('#FFFFFF'), 'truecolor'));
  expect(indexed).toContain(backgroundAnsi(parseColor(color), '256color'));
  expect(indexed).toContain(foregroundAnsi(parseColor('#000000'), '256color'));
});

test('removes control sequences before applying badge styling', () => {
  const name = '\x1b]8;;https://example.invalid\x07中文\x1b]8;;\x07\n\x85worker\x1b[0m';
  expect(sanitizeAgentText(name)).toBe('中文 worker');

  const badge = renderAgentBadge(name, undefined, 'blue', 'text', false);
  expect(stripVTControlCharacters(badge)).toMatch(/^中文 +worker$/);
  expect(badge).not.toMatch(/https:|\x1b\]|\x1b\[0m|[\r\n\x85]/);
});

test('restores the selection background after a nested badge and closes it after clipping', () => {
  const selectedBg = parseColor('#223344');
  const open = backgroundAnsi(selectedBg, 'truecolor');
  const theme = {
    colors: { selectedBg },
    getColorMode: () => 'truecolor',
    style: (text, style) => styleText(text, style, 'truecolor'),
  } as Theme;
  const badge = renderAgentBadge('worker', theme, 'red');
  const content = badge + '中文'.repeat(20);

  const selected = paintAgentLine(content, 16, theme, true);
  expect(visibleWidth(selected)).toBe(16);
  expect(selected).toStartWith(open);
  expect(selected).toContain('\x1b[49m' + open);
  expect(selected).toEndWith('\x1b[49m');
  expect(paintAgentLine(content, 16, theme)).not.toContain(open);
});
