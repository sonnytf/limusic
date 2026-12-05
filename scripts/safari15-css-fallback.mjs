#!/usr/bin/env node
/**
 * Build-time CSS fallback generator for macOS 12 WKWebView (WebKit 17613 / Safari 15.6).
 *
 * Why this exists:
 * 1. Tailwind CSS v4 uses `@supports (color: color-mix(in lab, red, red))` for opacity utilities
 *    and leaves solid fallback declarations (e.g. `.bg-foreground\/5 { background-color: var(--foreground) }`)
 *    outside. WebKit 17613 skips the `@supports` block, turning faint buttons solid white/black.
 * 2. Limusic themes define `--background`, `--card`, `--popover`, etc. with `oklch(... var(--hue))`.
 *    WebKit 17613 rejects `oklch()` containing dynamic `var()`, making dialogs and cards transparent.
 *
 * This script injects `@supports not (color: color-mix(in lab, red, red))` overrides with static
 * sRGB `rgb()` / `rgba()` values and `--*-rgb` companion tokens, plus inline fallbacks for unguarded
 * `color-mix()` declarations (e.g. LayerChart), leaving macOS 13.3+ / modern WebKit untouched.
 */

import fs from 'node:fs';
import path from 'node:path';

const SUPPORTS_MIX_HEADER = '@supports (color:color-mix(in lab, red, red))';
const SUPPORTS_NOT_MIX_HEADER = '@supports not (color:color-mix(in lab, red, red))';

const DEFAULT_NUM_VARS = {
	'--hue': 326,
	'--art-h': 326,
	'--m3-c': 1,
	'--m3-seed-h': 294,
	'--m3-p-h': 294
};

const NAMED_COLORS = {
	black: [0, 0, 0, 1],
	white: [255, 255, 255, 1],
	red: [255, 0, 0, 1],
	transparent: [0, 0, 0, 0]
};

function clamp01(n) {
	return Math.max(0, Math.min(1, n));
}

function toSrgbByte(linear) {
	const c = clamp01(linear);
	const v = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
	return Math.round(clamp01(v) * 255);
}

function oklabToRgba(L, a, b, alpha = 1) {
	const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
	const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
	const s_ = L - 0.0894841775 * a - 1.2914855480 * b;

	const l = l_ * l_ * l_;
	const m = m_ * m_ * m_;
	const s = s_ * s_ * s_;

	const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
	const mg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
	const sb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

	return [toSrgbByte(lr), toSrgbByte(mg), toSrgbByte(sb), clamp01(alpha)];
}

function oklchToRgba(L, C, Hdeg, alpha = 1) {
	const rad = (Hdeg * Math.PI) / 180;
	return oklabToRgba(L, C * Math.cos(rad), C * Math.sin(rad), alpha);
}

function findMatchingParen(str, openIdx) {
	let depth = 0;
	let quote = null;
	for (let i = openIdx; i < str.length; i++) {
		const ch = str[i];
		if (ch === '\\') {
			i++;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === '(') {
			depth++;
		} else if (ch === ')') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function findMatchingBrace(str, openIdx) {
	let depth = 0;
	let quote = null;
	for (let i = openIdx; i < str.length; i++) {
		const ch = str[i];
		if (ch === '\\') {
			i++;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '/' && str[i + 1] === '*') {
			const end = str.indexOf('*/', i + 2);
			i = end === -1 ? str.length : end + 1;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === '{') {
			depth++;
		} else if (ch === '}') {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function findNextBraceOpen(str, fromIdx) {
	let quote = null;
	for (let i = fromIdx; i < str.length; i++) {
		const ch = str[i];
		if (ch === '\\') {
			i++;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '/' && str[i + 1] === '*') {
			const end = str.indexOf('*/', i + 2);
			i = end === -1 ? str.length : end + 1;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '{') return i;
	}
	return -1;
}

function splitTopLevelCommas(str) {
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < str.length; i++) {
		const ch = str[i];
		if (ch === '(') depth++;
		else if (ch === ')') depth--;
		else if (ch === ',' && depth === 0) {
			parts.push(str.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(str.slice(start).trim());
	return parts;
}

function splitSpaceArgs(str) {
	const parts = [];
	let depth = 0;
	let start = -1;
	for (let i = 0; i < str.length; i++) {
		const ch = str[i];
		if (ch === '(') {
			if (start === -1) start = i;
			depth++;
		} else if (ch === ')') {
			depth--;
		} else if (/\s/.test(ch) && depth === 0) {
			if (start !== -1) {
				parts.push(str.slice(start, i));
				start = -1;
			}
		} else if (start === -1) {
			start = i;
		}
	}
	if (start !== -1) parts.push(str.slice(start));
	return parts;
}

function resolveNumericExpr(expr, scopeVars) {
	let s = expr.trim();
	// Iteratively resolve var(--name[, fallback])
	for (let pass = 0; pass < 6; pass++) {
		const m = s.match(/var\((--[a-zA-Z0-9_-]+)(?:\s*,\s*([^()]+|\([^()]*\)))?\)/);
		if (!m) break;
		const name = m[1];
		let rep;
		if (scopeVars[name] !== undefined) {
			rep = String(scopeVars[name]);
		} else if (DEFAULT_NUM_VARS[name] !== undefined) {
			rep = String(DEFAULT_NUM_VARS[name]);
		} else if (m[2] !== undefined) {
			rep = m[2].trim();
		} else {
			return null;
		}
		s = s.slice(0, m.index) + rep + s.slice(m.index + m[0].length);
	}
	s = s.replace(/^calc\(/, '(');
	if (!/^[0-9eE.+\-*/()\s]+$/.test(s)) return null;
	try {
		const val = Function(`"use strict"; return (${s});`)();
		return typeof val === 'number' && Number.isFinite(val) ? val : null;
	} catch {
		return null;
	}
}

function parseHexColor(hex) {
	const h = hex.slice(1);
	if (h.length === 3 || h.length === 4) {
		const r = parseInt(h[0] + h[0], 16);
		const g = parseInt(h[1] + h[1], 16);
		const b = parseInt(h[2] + h[2], 16);
		const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
		return [r, g, b, a];
	}
	if (h.length === 6 || h.length === 8) {
		const r = parseInt(h.slice(0, 2), 16);
		const g = parseInt(h.slice(2, 4), 16);
		const b = parseInt(h.slice(4, 6), 16);
		const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
		return [r, g, b, a];
	}
	return null;
}

function parseColorLiteral(raw, scopeVars = {}) {
	const s = raw.trim();
	const lower = s.toLowerCase();
	if (NAMED_COLORS[lower]) return NAMED_COLORS[lower];
	if (s.startsWith('#')) return parseHexColor(s);

	if (lower.startsWith('oklch(') && s.endsWith(')')) {
		const inner = s.slice(6, -1).trim();
		const [colorPart, alphaPart] = inner.split('/').map((x) => x.trim());
		const comps = splitSpaceArgs(colorPart);
		if (comps.length < 3) return null;
		const lRaw = comps[0];
		const L = lRaw.endsWith('%')
			? parseFloat(lRaw) / 100
			: resolveNumericExpr(lRaw, scopeVars);
		const C = resolveNumericExpr(comps[1], scopeVars);
		const H = resolveNumericExpr(comps[2], scopeVars);
		if (L === null || C === null || H === null) return null;
		let alpha = 1;
		if (alphaPart !== undefined) {
			alpha = alphaPart.endsWith('%')
				? parseFloat(alphaPart) / 100
				: parseFloat(alphaPart);
			if (!Number.isFinite(alpha)) return null;
		}
		return oklchToRgba(L, C, H, alpha);
	}

	if (lower.startsWith('oklab(') && s.endsWith(')')) {
		const inner = s.slice(6, -1).trim();
		const [colorPart, alphaPart] = inner.split('/').map((x) => x.trim());
		const comps = splitSpaceArgs(colorPart);
		if (comps.length < 3) return null;
		const lRaw = comps[0];
		const L = lRaw.endsWith('%')
			? parseFloat(lRaw) / 100
			: resolveNumericExpr(lRaw, scopeVars);
		const A = resolveNumericExpr(comps[1], scopeVars);
		const B = resolveNumericExpr(comps[2], scopeVars);
		if (L === null || A === null || B === null) return null;
		let alpha = 1;
		if (alphaPart !== undefined) {
			alpha = alphaPart.endsWith('%')
				? parseFloat(alphaPart) / 100
				: parseFloat(alphaPart);
			if (!Number.isFinite(alpha)) return null;
		}
		return oklabToRgba(L, A, B, alpha);
	}

	if ((lower.startsWith('rgb(') || lower.startsWith('rgba(')) && s.endsWith(')')) {
		const inner = s.slice(s.indexOf('(') + 1, -1).trim();
		const [rgbPart, alphaPart] = inner.split('/').map((x) => x.trim());
		const nums = rgbPart.includes(',')
			? rgbPart.split(',').map((x) => parseFloat(x.trim()))
			: splitSpaceArgs(rgbPart).map((x) => parseFloat(x));
		if (nums.length < 3 || nums.some((n) => !Number.isFinite(n))) return null;
		let alpha = nums[3] ?? 1;
		if (alphaPart !== undefined) {
			alpha = alphaPart.endsWith('%')
				? parseFloat(alphaPart) / 100
				: parseFloat(alphaPart);
		}
		return [Math.round(nums[0]), Math.round(nums[1]), Math.round(nums[2]), clamp01(alpha)];
	}

	return null;
}

function formatCssColor([r, g, b, a]) {
	if (a >= 0.999) return `rgb(${r},${g},${b})`;
	const aStr = Number(a.toFixed(4)).toString();
	return `rgba(${r},${g},${b},${aStr})`;
}

function blendOverBg([r, g, b, a], isDark) {
	if (a >= 0.999) return [r, g, b];
	const [br, bg, bb] = isDark ? [36, 33, 38] : [255, 255, 255];
	return [
		Math.round(r * a + br * (1 - a)),
		Math.round(g * a + bg * (1 - a)),
		Math.round(b * a + bb * (1 - a))
	];
}

function splitDeclarations(body) {
	const decls = [];
	let cur = '';
	let paren = 0;
	let quote = null;
	for (let i = 0; i < body.length; i++) {
		const ch = body[i];
		if (ch === '\\') {
			cur += ch;
			if (i + 1 < body.length) cur += body[++i];
			continue;
		}
		if (quote) {
			cur += ch;
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === '(') {
			paren++;
			cur += ch;
		} else if (ch === ')') {
			paren--;
			cur += ch;
		} else if (ch === ';' && paren === 0) {
			if (cur.trim()) decls.push(cur.trim());
			cur = '';
		} else {
			cur += ch;
		}
	}
	if (cur.trim()) decls.push(cur.trim());
	return decls;
}

function replaceModernColorFuncsInVal(val, scopeVars) {
	let out = '';
	let i = 0;
	let changed = false;
	while (i < val.length) {
		const low = val.slice(i).toLowerCase();
		const nextLch = low.indexOf('oklch(');
		const nextLab = low.indexOf('oklab(');
		let rel = -1;
		let prefixLen = 0;
		if (nextLch !== -1 && (nextLab === -1 || nextLch < nextLab)) {
			rel = nextLch;
			prefixLen = 5;
		} else if (nextLab !== -1) {
			rel = nextLab;
			prefixLen = 5;
		}
		if (rel === -1) {
			out += val.slice(i);
			break;
		}
		const abs = i + rel;
		const close = findMatchingParen(val, abs + prefixLen);
		if (close === -1) {
			out += val.slice(i);
			break;
		}
		const expr = val.slice(abs, close + 1);
		const rgba = parseColorLiteral(expr, scopeVars);
		if (rgba) {
			out += val.slice(i, abs) + formatCssColor(rgba);
			changed = true;
		} else {
			out += val.slice(i, close + 1);
		}
		i = close + 1;
	}
	if (/\bin\s+(?:oklab|oklch|srgb)\b/.test(out)) {
		out = out.replace(/\s+\bin\s+(?:oklab|oklch|srgb)\b/g, '');
		changed = true;
	}
	return changed ? out : null;
}

/**
 * Pass 1: Process all rule blocks that define theme color custom properties (`--foo: oklch(...)` / `#hex`),
 * plus any rule containing `oklch(...)`, `oklab(...)`, or gradient `in oklab` interpolation.
 * Injects `@supports not (color:color-mix(in lab, red, red))` right after each matching rule.
 */
function injectThemeColorFallbacks(css) {
	const definedRgbTokens = new Set();
	let out = '';
	let i = 0;
	let injectedBlocks = 0;
	let generatedRgbTokens = 0;
	let convertedOklchVars = 0;
	const pendingAliases = [];

	while (i < css.length) {
		const braceOpen = findNextBraceOpen(css, i);
		if (braceOpen === -1) {
			out += css.slice(i);
			break;
		}
		const header = css.slice(i, braceOpen);
		const trimmedHeader = header.trim();

		// Enter at-rules with nested blocks (`@layer`, `@media`, `@supports`) recursively except `@property`
		if (
			trimmedHeader.startsWith('@layer') ||
			trimmedHeader.startsWith('@media') ||
			trimmedHeader.startsWith('@supports')
		) {
			const braceClose = findMatchingBrace(css, braceOpen);
			if (braceClose === -1) {
				out += css.slice(i);
				break;
			}
			const inner = css.slice(braceOpen + 1, braceClose);
			if (trimmedHeader.startsWith('@supports')) {
				out += css.slice(i, braceClose + 1);
			} else {
				const res = injectThemeColorFallbacks(inner);
				res.definedRgbTokens.forEach((t) => definedRgbTokens.add(t));
				injectedBlocks += res.injectedBlocks;
				generatedRgbTokens += res.generatedRgbTokens;
				convertedOklchVars += res.convertedOklchVars;
				out += `${header}{${res.css}}`;
			}
			i = braceClose + 1;
			continue;
		}

		const braceClose = findMatchingBrace(css, braceOpen);
		if (braceClose === -1) {
			out += css.slice(i);
			break;
		}

		const body = css.slice(braceOpen + 1, braceClose);
		const blockText = css.slice(i, braceClose + 1);

		if (trimmedHeader.startsWith('@property') || trimmedHeader.startsWith('@font-face') || trimmedHeader.startsWith('@keyframes')) {
			out += blockText;
			i = braceClose + 1;
			continue;
		}

		const decls = splitDeclarations(body);
		const scopeVars = { ...DEFAULT_NUM_VARS };
		for (const d of decls) {
			const colon = d.indexOf(':');
			if (colon === -1) continue;
			const prop = d.slice(0, colon).trim();
			const val = d.slice(colon + 1).trim();
			if (prop.startsWith('--')) {
				const n = resolveNumericExpr(val, scopeVars);
				if (n !== null) scopeVars[prop] = n;
			}
		}

		const isDark = /\.dark\b|\.theme-amoled\b/.test(trimmedHeader);
		const fallbackDecls = [];

		for (const d of decls) {
			const colon = d.indexOf(':');
			if (colon === -1) continue;
			const prop = d.slice(0, colon).trim();
			const val = d.slice(colon + 1).trim();
			if (val.toLowerCase().includes('color-mix(')) continue;

			if (!prop.startsWith('--')) {
				const modernRep = replaceModernColorFuncsInVal(val, scopeVars);
				if (modernRep !== null) {
					fallbackDecls.push(`${prop}:${modernRep}`);
					convertedOklchVars++;
				}
				continue;
			}
			if (prop.endsWith('-rgb')) continue;

			// Gradient / utility vars: convert oklab/oklch or `in oklab`, never emit `--tw-*-rgb`
			if (prop.startsWith('--tw-')) {
				const modernRep = replaceModernColorFuncsInVal(val, scopeVars);
				if (modernRep !== null) {
					fallbackDecls.push(`${prop}:${modernRep}`);
					convertedOklchVars++;
				}
				continue;
			}

			// Alias to another theme CSS variable, e.g. `--color-border: var(--border)`
			const aliasMatch = val.match(/^var\((--[a-zA-Z0-9_-]+)\)$/);
			if (aliasMatch) {
				const target = aliasMatch[1];
				if (!target.startsWith('--tw-')) {
					pendingAliases.push({ prop, target });
					fallbackDecls.push(`__ALIAS__${prop}:${target}`);
				}
				continue;
			}

			if (val.toLowerCase().includes('oklch(') || val.toLowerCase().includes('oklab(') || val.startsWith('#') || /^rgba?\(/i.test(val)) {
				const rgba = parseColorLiteral(val, scopeVars);
				if (!rgba) continue;
				if (val.toLowerCase().includes('oklch(') || val.toLowerCase().includes('oklab(')) {
					fallbackDecls.push(`${prop}:${formatCssColor(rgba)}`);
					convertedOklchVars++;
				}
				const rgbForVar = blendOverBg(rgba, isDark);
				fallbackDecls.push(`${prop}-rgb:${rgbForVar[0]},${rgbForVar[1]},${rgbForVar[2]}`);
				definedRgbTokens.add(prop);
				generatedRgbTokens++;
			}
		}

		out += blockText;
		if (fallbackDecls.length > 0) {
			out += `${SUPPORTS_NOT_MIX_HEADER}{${trimmedHeader}{${fallbackDecls.join(';')}}}`;
			injectedBlocks++;
		}
		i = braceClose + 1;
	}

	// Resolve alias markers only when target actually has a defined `-rgb` token
	for (let pass = 0; pass < 3; pass++) {
		for (const { prop, target } of pendingAliases) {
			if (definedRgbTokens.has(target)) definedRgbTokens.add(prop);
		}
	}
	out = out.replace(/__ALIAS__(--[a-zA-Z0-9_-]+):(--[a-zA-Z0-9_-]+)(;?)/g, (_, prop, target, semi) => {
		if (definedRgbTokens.has(target)) {
			generatedRgbTokens++;
			return `${prop}-rgb:var(${target}-rgb)${semi}`;
		}
		return '';
	});
	// Clean empty `@supports not (...){sel{}}` blocks if all decls were filtered aliases
	out = out.replace(new RegExp(`${SUPPORTS_NOT_MIX_HEADER.replace(/[()]/g, '\\$&')}\\{[^{}]+\\{\\}\\}`, 'g'), '');

	return {
		css: out,
		definedRgbTokens,
		injectedBlocks,
		generatedRgbTokens,
		convertedOklchVars
	};
}

function parsePercentage(str) {
	const m = str.trim().match(/^([0-9]+(?:\.[0-9]+)?)%$/);
	return m ? parseFloat(m[1]) : null;
}

function extractColorArgToken(arg) {
	const m = arg.trim().match(/^var\((--[a-zA-Z0-9_-]+)(?:\s*,\s*(.+))?\)$/);
	if (!m) return null;
	return { token: m[1], fallback: m[2] ? m[2].trim() : null };
}

function resolveColorArgFallback(arg, pct, definedRgbTokens, selectorHint) {
	const trimmed = arg.trim();
	const alpha = clamp01(pct / 100);
	const alphaStr = Number(alpha.toFixed(4)).toString();

	if (trimmed.toLowerCase() === 'currentcolor') {
		if (alpha >= 0.85) return 'currentColor';
		return /\.dark\b/.test(selectorHint)
			? `rgba(255,255,255,${alphaStr})`
			: `rgba(140,140,140,${alphaStr})`;
	}

	const varInfo = extractColorArgToken(trimmed);
	if (varInfo) {
		if (definedRgbTokens.has(varInfo.token)) {
			return `rgba(var(${varInfo.token}-rgb),${alphaStr})`;
		}
		if (varInfo.token === '--color-danger') {
			return `rgba(239,68,68,${alphaStr})`;
		}
		if (varInfo.fallback) {
			if (varInfo.fallback.toLowerCase() === 'currentcolor') {
				return alpha >= 0.85 ? 'currentColor' : `rgba(140,140,140,${alphaStr})`;
			}
			const innerVar = extractColorArgToken(varInfo.fallback);
			if (innerVar && definedRgbTokens.has(innerVar.token)) {
				return `rgba(var(${innerVar.token}-rgb),${alphaStr})`;
			}
			const lit = parseColorLiteral(varInfo.fallback);
			if (lit) return formatCssColor([lit[0], lit[1], lit[2], lit[3] * alpha]);
		}
		// Fallback for lightningcss / chart surface variables
		if (varInfo.token.includes('surface-100')) {
			return `rgba(255,255,255,${alphaStr})`;
		}
		return `rgba(140,140,140,${alphaStr})`;
	}

	const lit = parseColorLiteral(trimmed);
	if (lit) {
		return formatCssColor([lit[0], lit[1], lit[2], lit[3] * alpha]);
	}
	return null;
}

function convertColorMixExpr(expr, definedRgbTokens, selectorHint) {
	// expr starts right after `color-mix(` and ends before `)`
	const args = splitTopLevelCommas(expr);
	if (args.length !== 3) return null;

	const parsePart = (part) => {
		const toks = splitSpaceArgs(part);
		if (toks.length === 1) return { color: toks[0], pct: null };
		const lastPct = parsePercentage(toks[toks.length - 1]);
		if (lastPct !== null) {
			return { color: toks.slice(0, -1).join(' '), pct: lastPct };
		}
		const firstPct = parsePercentage(toks[0]);
		if (firstPct !== null) {
			return { color: toks.slice(1).join(' '), pct: firstPct };
		}
		return { color: part, pct: null };
	};

	const p1 = parsePart(args[1]);
	const p2 = parsePart(args[2]);

	if (p2.color.toLowerCase() === 'transparent') {
		const pct = p1.pct ?? (p2.pct !== null ? 100 - p2.pct : 50);
		return resolveColorArgFallback(p1.color, pct, definedRgbTokens, selectorHint);
	}
	if (p1.color.toLowerCase() === 'transparent') {
		const pct = p2.pct ?? (p1.pct !== null ? 100 - p1.pct : 50);
		return resolveColorArgFallback(p2.color, pct, definedRgbTokens, selectorHint);
	}

	// Two-color mix (e.g. `color-mix(in oklab, var(--mood) 14%, var(--card))` or lightningcss light/dark)
	const pct1 = p1.pct ?? (p2.pct !== null ? 100 - p2.pct : 50);
	const c1Lit = parseColorLiteral(p1.color);
	const c2Lit = parseColorLiteral(p2.color);
	if (c1Lit && c2Lit) {
		const t = clamp01(pct1 / 100);
		return formatCssColor([
			Math.round(c1Lit[0] * t + c2Lit[0] * (1 - t)),
			Math.round(c1Lit[1] * t + c2Lit[1] * (1 - t)),
			Math.round(c1Lit[2] * t + c2Lit[2] * (1 - t)),
			clamp01(c1Lit[3] * t + c2Lit[3] * (1 - t))
		]);
	}

	if (p1.color.includes('--lightningcss-light')) {
		return 'var(--popover, rgba(32,32,38,0.94))';
	}

	// Pick dominant non-mood color so base surfaces (e.g. --card / --secondary) remain solid
	if (pct1 < 50 && /^var\(--[a-zA-Z0-9_-]+\)$/.test(p2.color.trim())) {
		return p2.color.trim();
	}
	if (/^var\(--[a-zA-Z0-9_-]+\)$/.test(p1.color.trim())) {
		return p1.color.trim();
	}
	return 'rgba(32,32,38,0.92)';
}

function replaceColorMixInValue(val, definedRgbTokens, selectorHint) {
	let out = '';
	let i = 0;
	let count = 0;
	while (i < val.length) {
		const pos = val.indexOf('color-mix(', i);
		if (pos === -1) {
			out += val.slice(i);
			break;
		}
		const close = findMatchingParen(val, pos + 'color-mix'.length);
		if (close === -1) {
			throw new Error(`Unbalanced color-mix( in value: ${val}`);
		}
		const inner = val.slice(pos + 'color-mix('.length, close);
		const converted = convertColorMixExpr(inner, definedRgbTokens, selectorHint);
		if (!converted) {
			throw new Error(`Unsupported color-mix() pattern: color-mix(${inner})`);
		}
		out += val.slice(i, pos) + converted;
		count++;
		i = close + 1;
	}
	return { value: out, count };
}

/**
 * Pass 2: Duplicate `@supports (color:color-mix(in lab, red, red)){...}` blocks as
 * `@supports not (color:color-mix(in lab, red, red)){...}` with converted color values.
 */
function injectSupportsNotBlocks(css, definedRgbTokens) {
	let out = '';
	let i = 0;
	let convertedMixCount = 0;

	while (i < css.length) {
		const pos = css.indexOf(SUPPORTS_MIX_HEADER, i);
		if (pos === -1) {
			out += css.slice(i);
			break;
		}
		const braceOpen = css.indexOf('{', pos + SUPPORTS_MIX_HEADER.length);
		if (braceOpen === -1) {
			out += css.slice(i);
			break;
		}
		const braceClose = findMatchingBrace(css, braceOpen);
		if (braceClose === -1) {
			throw new Error('Unbalanced @supports (color:color-mix(...)) block');
		}

		const inner = css.slice(braceOpen + 1, braceClose);
		const res = replaceColorMixInValue(inner, definedRgbTokens, inner);
		convertedMixCount += res.count;

		out += css.slice(i, braceClose + 1);
		out += `${SUPPORTS_NOT_MIX_HEADER}{${res.value}}`;
		i = braceClose + 1;
	}

	return { css: out, convertedMixCount };
}

/**
 * Pass 3: For any remaining `color-mix(` outside `@supports` (e.g. LayerChart component CSS),
 * insert a fallback declaration immediately before the property declaration inside the same rule.
 */
function injectInlineColorMixFallbacks(css, definedRgbTokens) {
	let out = '';
	let i = 0;
	let inlineFallbacks = 0;

	while (i < css.length) {
		const pos = css.indexOf('color-mix(', i);
		if (pos === -1) {
			out += css.slice(i);
			break;
		}

		// Skip the `@supports (color:color-mix(...))` condition and any block immediately following it
		const pre = css.slice(Math.max(0, pos - 30), pos);
		if (pre.includes('@supports')) {
			out += css.slice(i, pos + 'color-mix('.length);
			i = pos + 'color-mix('.length;
			continue;
		}

		// Check if inside `@supports (color:color-mix(...))` body (already mirrored in Pass 2)
		const lastSupports = css.lastIndexOf(SUPPORTS_MIX_HEADER, pos);
		if (lastSupports !== -1) {
			const sOpen = css.indexOf('{', lastSupports + SUPPORTS_MIX_HEADER.length);
			const sClose = sOpen !== -1 ? findMatchingBrace(css, sOpen) : -1;
			if (sClose > pos) {
				out += css.slice(i, pos + 'color-mix('.length);
				i = pos + 'color-mix('.length;
				continue;
			}
		}

		// Locate enclosing declaration: from last `{` or `;` before `pos`, up to next `;` or `}`
		const prevSemi = css.lastIndexOf(';', pos);
		const prevBrace = css.lastIndexOf('{', pos);
		const declStart = Math.max(prevSemi, prevBrace) + 1;

		let scan = pos;
		let paren = 0;
		let quote = null;
		let declEnd = css.length;
		for (; scan < css.length; scan++) {
			const ch = css[scan];
			if (ch === '\\') {
				scan++;
				continue;
			}
			if (quote) {
				if (ch === quote) quote = null;
				continue;
			}
			if (ch === '"' || ch === "'") quote = ch;
			else if (ch === '(') paren++;
			else if (ch === ')') paren--;
			else if ((ch === ';' || ch === '}') && paren === 0) {
				declEnd = scan;
				break;
			}
		}

		const fullDecl = css.slice(declStart, declEnd);
		const colon = fullDecl.indexOf(':');
		if (colon === -1) {
			throw new Error(`Invalid CSS declaration around color-mix: ${fullDecl}`);
		}
		const prop = fullDecl.slice(0, colon).trim();
		const val = fullDecl.slice(colon + 1).trim();
		const res = replaceColorMixInValue(val, definedRgbTokens, '');
		inlineFallbacks += res.count;

		out += css.slice(i, declStart) + `${prop}:${res.value};` + fullDecl;
		i = declEnd;
	}

	return { css: out, inlineFallbacks };
}

function collectCssFiles(dir) {
	const results = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) results.push(...collectCssFiles(full));
		else if (entry.isFile() && entry.name.endsWith('.css')) results.push(full);
	}
	return results.sort();
}

function verifyOutputCss(filePath, css, allDefinedRgbTokens) {
	// 1. Balanced braces
	let depth = 0;
	let quote = null;
	for (let i = 0; i < css.length; i++) {
		const ch = css[i];
		if (ch === '\\') {
			i++;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === '/' && css[i + 1] === '*') {
			const end = css.indexOf('*/', i + 2);
			i = end === -1 ? css.length : end + 1;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth < 0) throw new Error(`Negative brace depth in ${filePath} at ${i}`);
		}
	}
	if (depth !== 0) throw new Error(`Unbalanced braces (${depth}) in ${filePath}`);

	// 2. Zero color-mix() or oklch() inside `@supports not (...)` blocks
	let idx = 0;
	while (true) {
		const pos = css.indexOf(SUPPORTS_NOT_MIX_HEADER, idx);
		if (pos === -1) break;
		const open = css.indexOf('{', pos + SUPPORTS_NOT_MIX_HEADER.length);
		const close = findMatchingBrace(css, open);
		const body = css.slice(open + 1, close);
		if (body.includes('color-mix(') || body.includes('oklch(') || body.includes('oklab(')) {
			throw new Error(`Unconverted color-mix()/oklch()/oklab() found inside @supports not in ${filePath}: ${body.slice(0, 160)}`);
		}
		idx = close + 1;
	}

	// 3. Every `var(--foo-rgb)` used must exist in global definedRgbTokens
	for (const m of css.matchAll(/var\((--[a-zA-Z0-9_-]+)-rgb\)/g)) {
		if (!allDefinedRgbTokens.has(m[1])) {
			throw new Error(`Undefined companion token var(${m[1]}-rgb) in ${filePath}`);
		}
	}
}

function main() {
	const targetDir = path.resolve(process.argv[2] || 'ui/build');
	if (!fs.existsSync(targetDir)) {
		console.error(`Target directory does not exist: ${targetDir}`);
		process.exit(1);
	}

	const files = collectCssFiles(targetDir);
	if (files.length === 0) {
		console.error(`No CSS files found under: ${targetDir}`);
		process.exit(1);
	}

	// Pass 1 across all files first so global `--*-rgb` tokens (from layout CSS) are known to chunk CSS files
	const pass1Results = files.map((filePath) => {
		const raw = fs.readFileSync(filePath, 'utf8');
		if (raw.includes(SUPPORTS_NOT_MIX_HEADER)) {
			throw new Error(`CSS already patched (non-idempotent run): ${filePath}`);
		}
		const r1 = injectThemeColorFallbacks(raw);
		return { filePath, ...r1 };
	});

	const allDefinedRgbTokens = new Set();
	for (const r of pass1Results) {
		r.definedRgbTokens.forEach((t) => allDefinedRgbTokens.add(t));
	}

const DISABLE_ENTER_EXIT_ANIM_RULE =
	`${SUPPORTS_NOT_MIX_HEADER}{[data-slot="dialog-overlay"],[data-slot="dialog-content"],[data-slot="alert-dialog-overlay"],[data-slot="alert-dialog-content"],[data-slot="popover-content"],[data-slot="select-content"],[data-slot="tooltip-content"],[data-slot="dropdown-menu-content"],[data-slot="context-menu-content"]{animation:none!important}}`;

	let totalBlocks = 0;
	let totalRgbTokens = 0;
	let totalOklchVars = 0;
	let totalSupportsMix = 0;
	let totalInlineMix = 0;
	let totalAnimDisabled = 0;

	for (const r of pass1Results) {
		const r2 = injectSupportsNotBlocks(r.css, allDefinedRgbTokens);
		const r3 = injectInlineColorMixFallbacks(r2.css, allDefinedRgbTokens);
		let finalCss = r3.css;
		if (finalCss.includes('@keyframes enter')) {
			finalCss += DISABLE_ENTER_EXIT_ANIM_RULE;
			totalAnimDisabled++;
		}
		verifyOutputCss(r.filePath, finalCss, allDefinedRgbTokens);
		if (finalCss !== fs.readFileSync(r.filePath, 'utf8')) {
			fs.writeFileSync(r.filePath, finalCss, 'utf8');
		}
		totalBlocks += r.injectedBlocks;
		totalRgbTokens += r.generatedRgbTokens;
		totalOklchVars += r.convertedOklchVars;
		totalSupportsMix += r2.convertedMixCount;
		totalInlineMix += r3.inlineFallbacks;
	}

	console.log(
		`[safari15-css-fallback] processed ${files.length} CSS files: ` +
			`${totalBlocks} theme fallback blocks, ` +
			`${totalOklchVars} oklch vars -> sRGB, ` +
			`${totalRgbTokens} --*-rgb tokens, ` +
			`${totalSupportsMix} @supports color-mix mirrored, ` +
			`${totalInlineMix} inline color-mix fallbacks injected, ` +
			`${totalAnimDisabled} enter/exit animation fallback(s)`
	);
}

main();
