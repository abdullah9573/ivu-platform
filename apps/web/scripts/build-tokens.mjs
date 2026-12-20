// Writes src/styles/tokens.css and src/styles/theme.css from the Design folder's tokens.json
// (Design/IVU design system/, the source of truth; decision log 2026-12-21). The logic is in
// src/styles/generate-tokens.ts (Node runs TypeScript directly), so the unit test checks the same
// code. Paths are relative to this file, so it runs from any directory.
import fs from 'node:fs';
import path from 'node:path';
import { buildThemeCss, buildTokensCss } from '../src/styles/generate-tokens.ts';

const web = path.resolve(import.meta.dirname, '..');
const source = path.resolve(web, '../../Design/IVU design system/tokens.json');
const tokens = JSON.parse(fs.readFileSync(source, 'utf8'));
fs.writeFileSync(path.join(web, 'src/styles/tokens.css'), buildTokensCss(tokens));
fs.writeFileSync(path.join(web, 'src/styles/theme.css'), buildThemeCss(tokens));
console.log('tokens.css and theme.css written');
