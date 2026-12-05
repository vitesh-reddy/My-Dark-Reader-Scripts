// ==UserScript==
// @name         Dark Reader Companion
// @namespace    vitesh-reddy
// @version      2.5.2
// @description  Fills the gaps in Dark Reader's dynamic theme on any site: stylesheets it can't read, a fallback style that never clears, var() colours it skips, @keyframes it never recolours, white SVG control bodies, and text it leaves unreadable, and inverted canvases (Google Docs, Sheets) mapped to the theme's colours. Leaves a page as it was while Dark Reader is off.
// @match        *://*/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_addElement
// @connect      *
// ==/UserScript==

(function () {
    'use strict';

    // SVG and XML documents (an <object> or an .svg tab) have no canvas or HTML styling to fix.
    if (!(document instanceof HTMLDocument) || !document.documentElement) return;

    const root = document.documentElement;
    const MIN_TEXT_CONTRAST = 3;
    const TARGET_TEXT_CONTRAST = 4.5;
    const debug = (...args) => console.debug('[Dark Reader Companion]', ...args);

    // Dark Reader drops data-darkreader-mode while it re-applies a theme (removeStyle in inject/index.js)
    // and can leave it unset when only the colours changed, while data-darkreader-scheme stays. Its static
    // and filter modes set the mode to "static" or "filter" and never set the scheme.
    const isDarkReaderDark = () =>
        root.getAttribute('data-darkreader-scheme') === 'dark' &&
        (root.getAttribute('data-darkreader-mode') || 'dynamic') === 'dynamic';

    // ------------------------------------------------------------ styles
    // Pages with a strict Content-Security-Policy block a <style> this script makes itself. GM_addElement
    // creates it from Tampermonkey's side, which the policy doesn't cover. A changed text gets a fresh
    // element, since editing one made here could be blocked again.

    function createStyle(attributes, css) {
        if (typeof GM_addElement === 'function') {
            return GM_addElement(document.head || root, 'style', { ...attributes, textContent: css });
        }
        const style = document.createElement('style');
        for (const [name, value] of Object.entries(attributes)) style.setAttribute(name, value);
        style.textContent = css;
        (document.head || root).appendChild(style);
        return style;
    }

    // A changed text gets a fresh element at the end of <head>; layers are then moved into place by
    // placeAfterRun, and the other sheets don't depend on where they sit.
    function updateStyle(style, attributes, css) {
        if (style && style.isConnected && style.textContent === css) return style;
        const next = createStyle(attributes, css);
        if (style) style.remove();
        return next;
    }

    // ---------------------------------------------------------- colours

    let canvasContext = null;
    try {
        canvasContext = document.createElement('canvas').getContext('2d');
    } catch (e) {
        canvasContext = null;
    }
    const COLOR_KEYWORDS = new Set(['transparent', 'currentcolor', 'inherit', 'initial', 'unset', 'revert', 'revert-layer', 'none', 'auto']);

    function parseRgbString(value) {
        const m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(value);
        if (!m) return null;
        const a = m[4] === undefined ? 1 : m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
        return { r: Math.round(+m[1]), g: Math.round(+m[2]), b: Math.round(+m[3]), a };
    }

    // Any CSS colour string to {r, g, b, a}, or null. The canvas normalises named, hex, hsl and the rest.
    function parseColor(value) {
        if (!value || !canvasContext) return null;
        const v = value.trim();
        if (!v || COLOR_KEYWORDS.has(v.toLowerCase()) || v.includes('var(')) return null;
        const direct = parseRgbString(v);
        if (direct) return direct;
        canvasContext.fillStyle = '#000000';
        canvasContext.fillStyle = v;
        const first = canvasContext.fillStyle;
        canvasContext.fillStyle = '#ffffff';
        canvasContext.fillStyle = v;
        if (canvasContext.fillStyle !== first) return null;
        if (first.startsWith('#')) {
            return { r: parseInt(first.slice(1, 3), 16), g: parseInt(first.slice(3, 5), 16), b: parseInt(first.slice(5, 7), 16), a: 1 };
        }
        return parseRgbString(first);
    }

    // Dark Reader names a registered colour after its hex, with alpha only below 1 (rgbToHexString in inject/index.js).
    function darkReaderHex({ r, g, b, a }) {
        const parts = a != null && a < 1 ? [r, g, b, Math.round(a * 255)] : [r, g, b];
        return parts.map((x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
    }

    function luminance({ r, g, b }) {
        const lin = (c) => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    }

    function contrast(a, b) {
        const la = luminance(a);
        const lb = luminance(b);
        return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    }

    function blend(top, bottom) {
        const a = top.a;
        return {
            r: Math.round(top.r * a + bottom.r * (1 - a)),
            g: Math.round(top.g * a + bottom.g * (1 - a)),
            b: Math.round(top.b * a + bottom.b * (1 - a)),
            a: 1,
        };
    }

    function rgbToHsl({ r, g, b }) {
        const rn = r / 255;
        const gn = g / 255;
        const bn = b / 255;
        const max = Math.max(rn, gn, bn);
        const min = Math.min(rn, gn, bn);
        const l = (max + min) / 2;
        if (max === min) return { h: 0, s: 0, l };
        const d = max - min;
        const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        let h;
        if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
        else if (max === gn) h = (bn - rn) / d + 2;
        else h = (rn - gn) / d + 4;
        return { h: h * 60, s, l };
    }

    function hslToRgb({ h, s, l }) {
        const k = (n) => (n + h / 30) % 12;
        const a = s * Math.min(l, 1 - l);
        const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
        return { r: Math.round(f(0) * 255), g: Math.round(f(8) * 255), b: Math.round(f(4) * 255), a: 1 };
    }

    const toCss = ({ r, g, b }) => `rgb(${r}, ${g}, ${b})`;

    function themeColor(variable, fallback) {
        return getComputedStyle(root).getPropertyValue(variable).trim() || fallback;
    }

    // ------------------------------------------- Dark Reader colour registry
    // Dark Reader maps a colour once it sees it in a stylesheet it processes, and publishes the result as
    // --darkreader-{background|text|border}-<hex> on :root (registerColor in inject/index.js); a site variable
    // used as a colour gets --darkreader-{bg|text|border}--<name>. A plain <style> of never-matching rules
    // teaches it the colours and variables this script refers to, so every value below is Dark Reader's own.

    const REGISTRY_PROPERTY = { bg: 'background-color', text: 'color', border: 'border-color' };
    const REGISTRY_TYPE_NAME = { bg: 'background', text: 'text', border: 'border' };
    const VARIABLE_PREFIX = { bg: '--darkreader-bg', text: '--darkreader-text', border: '--darkreader-border' };

    const registry = { style: null, keys: new Set(), rules: [], flushQueued: false };

    function register(type, value) {
        const key = `${type}|${value}`;
        if (registry.keys.has(key)) return;
        registry.keys.add(key);
        registry.rules.push(`.drc-register-${registry.keys.size} { ${REGISTRY_PROPERTY[type]}: ${value}; }`);
        if (!registry.flushQueued) {
            registry.flushQueued = true;
            queueMicrotask(flushRegistry);
        }
    }

    function flushRegistry() {
        registry.flushQueued = false;
        if (!isDarkReaderDark() || !document.head || registry.rules.length === 0) return;
        registry.style = updateStyle(registry.style, { 'data-drc': 'register' }, registry.rules.join('\n'));
    }

    function mapLiteral(literal, type) {
        const color = parseColor(literal);
        if (!color) return literal;
        register(type, literal);
        return `var(--darkreader-${REGISTRY_TYPE_NAME[type]}-${darkReaderHex(color)}, ${literal})`;
    }

    function matchingParen(text, open) {
        let depth = 0;
        for (let i = open; i < text.length; i++) {
            if (text[i] === '(') depth++;
            else if (text[i] === ')' && --depth === 0) return i;
        }
        return -1;
    }

    // rgb()/hsl() with a var() inside, such as Tailwind's rgb(255 255 255 / var(--tw-bg-opacity)). The
    // literal channels go through Dark Reader's mapping and the alpha expression is kept as written.
    function mapColorFunction(value, type) {
        const m = /^\s*((?:rgb|hsl)a?)\(([\s\S]*)\)\s*$/i.exec(value);
        if (!m) return null;
        const fn = m[1].toLowerCase().startsWith('rgb') ? 'rgb' : 'hsl';
        const body = m[2];
        let channels = body;
        let alpha = null;
        const bySlash = splitTopLevel(body, '/');
        if (bySlash.length === 2) {
            [channels, alpha] = bySlash;
        } else {
            const byComma = splitTopLevel(body, ',');
            if (byComma.length === 4) {
                channels = byComma.slice(0, 3).join(' ');
                alpha = byComma[3];
            } else if (byComma.length === 3) {
                channels = byComma.join(' ');
            }
        }
        if (channels.includes('var(')) return null;
        const literal = `${fn}(${channels.trim()})`;
        const color = parseColor(literal);
        if (!color) return null;
        register(type, literal);
        const mapped = `var(--darkreader-${REGISTRY_TYPE_NAME[type]}-${darkReaderHex(color)}, ${literal})`;
        return alpha ? `rgb(from ${mapped} r g b / ${alpha.trim()})` : mapped;
    }

    // A site variable named as a background, used for a border, is a gap meant to match the surface.
    const BACKGROUND_VARIABLE = /background|(?:^|-)bg(?:-|$)/i;

    // Rewrites every colour in a CSS value to Dark Reader's mapped variable, keeping keywords, numbers and urls.
    function mapColorExpression(expression, type) {
        let out = '';
        let i = 0;
        while (i < expression.length) {
            const rest = expression.slice(i);
            let m;
            let consumed;
            if ((m = /^url\((?:[^()"']|"[^"]*"|'[^']*')*\)/i.exec(rest))) {
                out += m[0];
                consumed = m[0].length;
            } else if ((m = /^(?:rgb|hsl)a?\(/i.exec(rest)) && rest.slice(0, matchingParen(rest, m[0].length - 1) + 1).includes('var(')) {
                const end = matchingParen(rest, m[0].length - 1);
                const fnText = rest.slice(0, end + 1);
                out += mapColorFunction(fnText, type) || fnText;
                consumed = fnText.length;
            } else if ((m = /^var\(\s*(--[A-Za-z0-9_-]+)/.exec(rest)) && matchingParen(rest, 3) > 0) {
                // The variable and its fallback are mapped as one type.
                const varType = type === 'border' && BACKGROUND_VARIABLE.test(m[1].slice(2)) ? 'bg' : type;
                const end = matchingParen(rest, 3);
                register(varType, `var(${m[1]})`);
                out += `var(${VARIABLE_PREFIX[varType]}${m[1]}${mapColorExpression(rest.slice(m[0].length, end), varType)})`;
                consumed = end + 1;
            } else if ((m = /^(?:#[0-9a-fA-F]{3,8}\b|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([^()]*\))/.exec(rest))) {
                out += mapLiteral(m[0], type);
                consumed = m[0].length;
            } else if ((m = /^-?[A-Za-z][A-Za-z0-9-]*/.exec(rest))) {
                const word = m[0];
                out += COLOR_KEYWORDS.has(word.toLowerCase()) || word.startsWith('-') ? word : mapLiteral(word, type);
                consumed = word.length;
            } else {
                out += expression[i];
                consumed = 1;
            }
            i += consumed;
        }
        return out;
    }

    // ------------------------------------------------- CSS value helpers

    function splitTopLevel(text, separator) {
        const parts = [];
        let depth = 0;
        let quote = null;
        let start = 0;
        for (let i = 0; i < text.length; i++) {
            const c = text[i];
            if (quote) {
                if (c === quote && text[i - 1] !== '\\') quote = null;
            } else if (c === '"' || c === "'") {
                quote = c;
            } else if (c === '(') {
                depth++;
            } else if (c === ')') {
                depth--;
            } else if (depth === 0 && (separator === ' ' ? /\s/.test(c) : c === separator)) {
                parts.push(text.slice(start, i));
                start = i + 1;
            }
        }
        parts.push(text.slice(start));
        return parts.map((p) => p.trim()).filter(Boolean);
    }

    function parseDeclarations(cssText) {
        const declarations = [];
        for (const part of splitTopLevel(cssText, ';')) {
            const colon = part.indexOf(':');
            if (colon < 1) continue;
            const property = part.slice(0, colon).trim().toLowerCase();
            let value = part.slice(colon + 1).trim();
            const important = /!\s*important\s*$/i.test(value);
            if (important) value = value.replace(/!\s*important\s*$/i, '').trim();
            declarations.push({ property, value, important });
        }
        return declarations;
    }

    const BORDER_STYLES = new Set(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);
    const DECORATION_WORDS = new Set(['none', 'underline', 'overline', 'line-through', 'blink', 'solid', 'double', 'dotted', 'dashed', 'wavy', 'auto', 'from-font', 'spelling-error', 'grammar-error']);
    const LENGTH = /^-?[\d.]+(?:px|em|rem|%|pt|pc|cm|mm|in|q|vw|vh|vmin|vmax|ch|ex|lh|rlh)?$|^(?:thin|medium|thick)$|^(?:calc|min|max|clamp)\(/i;

    function varFallback(token) {
        const m = /^var\(\s*--[A-Za-z0-9_-]+\s*,(.*)\)$/s.exec(token);
        return m ? m[1].trim() : null;
    }

    // The colour part of a border-like or text-decoration shorthand, or null when there isn't one.
    function colorPartOf(value, isDecoration) {
        const tokens = splitTopLevel(value, ' ').filter((t) => {
            const lower = t.toLowerCase();
            if (isDecoration ? DECORATION_WORDS.has(lower) : BORDER_STYLES.has(lower)) return false;
            if (LENGTH.test(t)) return false;
            if (t.startsWith('var(')) {
                const fallback = varFallback(t);
                if (fallback && LENGTH.test(fallback)) return false;
            }
            return true;
        });
        if (tokens.length === 0) return null;
        return tokens[tokens.length - 1];
    }

    // Shorthands Dark Reader leaves untouched when their value contains var(): its list
    // (shorthandVarDependantProperties in inject/index.js) has only background, border, border-color,
    // the four physical sides, outline and outline-color.
    const SKIPPED_VAR_SHORTHANDS = {
        'border-block': ['border-block-start-color', 'border-block-end-color'],
        'border-inline': ['border-inline-start-color', 'border-inline-end-color'],
        'border-block-start': ['border-block-start-color'],
        'border-block-end': ['border-block-end-color'],
        'border-inline-start': ['border-inline-start-color'],
        'border-inline-end': ['border-inline-end-color'],
        'border-block-color': ['border-block-start-color', 'border-block-end-color'],
        'border-inline-color': ['border-inline-start-color', 'border-inline-end-color'],
        'text-decoration': ['text-decoration-color'],
        'column-rule': ['column-rule-color'],
    };

    // Colour longhands whose rgb()/hsl() value with a var() inside is re-emitted.
    const COLOR_LONGHANDS = new Set([
        'color', 'background-color', 'border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
        'border-block-start-color', 'border-block-end-color', 'border-inline-start-color', 'border-inline-end-color',
        'outline-color', 'fill', 'stroke', 'caret-color', 'text-decoration-color', 'column-rule-color', '-webkit-text-fill-color',
    ]);
    const INTERESTING_RULE = /border-block|border-inline|text-decoration|column-rule|(?:rgb|hsl)a?\([^;]*var\(|border(?:-top|-right|-bottom|-left|-color)?:[^;]*var\(/i;

    const TEXT_PROPS = new Set(['color', 'fill', 'stroke', 'caret-color', '-webkit-text-fill-color', 'text-decoration-color', 'stop-color']);
    function propertyType(property) {
        if (property.startsWith('background')) return 'bg';
        if (TEXT_PROPS.has(property)) return 'text';
        if (property.startsWith('border') || property.startsWith('outline') || property === 'column-rule-color') return 'border';
        return null;
    }

    // ----------------------------------------------- per-stylesheet layer
    // For every stylesheet, a <style class="stylus"> placed right after it and after Dark Reader's own
    // override style for it. Dark Reader skips class "stylus" (shouldManageStyle), so the values stay exactly
    // as written here, already mapped through Dark Reader's variables.

    const layers = new Map(); // owner node -> { style, signature }

    function isOwnOrDarkReaderNode(node) {
        return !node || node.nodeType !== 1 || node.hasAttribute('data-drc') || node.classList.contains('darkreader') || node.classList.contains('stylus');
    }

    function readableRules(sheet) {
        try {
            return sheet.cssRules;
        } catch (e) {
            return null;
        }
    }

    // The at-rule a nested block sits in, re-opened in the layer, or null to leave a block out.
    function wrapperOpen(rule) {
        if (typeof CSSMediaRule !== 'undefined' && rule instanceof CSSMediaRule) return `@media ${rule.media.mediaText} {`;
        if (typeof CSSSupportsRule !== 'undefined' && rule instanceof CSSSupportsRule) return `@supports ${rule.conditionText} {`;
        if (typeof CSSLayerBlockRule !== 'undefined' && rule instanceof CSSLayerBlockRule) return rule.name ? `@layer ${rule.name} {` : null;
        if (typeof CSSContainerRule !== 'undefined' && rule instanceof CSSContainerRule) return `@container ${rule.containerName || ''} ${rule.containerQuery || rule.conditionText} {`;
        if (typeof CSSScopeRule !== 'undefined' && rule instanceof CSSScopeRule) return `@scope ${rule.start ? `(${rule.start})` : ''} ${rule.end ? `to (${rule.end})` : ''} {`;
        if (typeof CSSStartingStyleRule !== 'undefined' && rule instanceof CSSStartingStyleRule) return '@starting-style {';
        return null;
    }

    // Calls visit(styleRule, wrappers) for every style rule, in cascade order, and onKeyframes for @keyframes.
    function walkRules(rules, wrappers, visit, onKeyframes, depth) {
        if (!rules || depth > 6) return;
        for (const rule of rules) {
            if (rule instanceof CSSImportRule) {
                if (rule.styleSheet) walkRules(readableRules(rule.styleSheet), wrappers, visit, onKeyframes, depth + 1);
            } else if (rule instanceof CSSStyleRule) {
                visit(rule, wrappers);
                // A nested rule's selectorText is relative, such as `& tr`, so it is re-emitted inside its parent.
                if (rule.cssRules && rule.cssRules.length) walkRules(rule.cssRules, wrappers.concat(`${rule.selectorText} {`), visit, onKeyframes, depth + 1);
            } else if (rule instanceof CSSKeyframesRule) {
                if (onKeyframes) onKeyframes(rule, wrappers);
            } else if (rule.cssRules) {
                const open = wrapperOpen(rule);
                if (open) walkRules(rule.cssRules, wrappers.concat(open), visit, onKeyframes, depth + 1);
            }
        }
    }

    // Physical border shorthands Dark Reader reads through getPropertyValue. When a later declaration in the
    // same rule overrides one side, as in `border: 1px solid var(--c); border-top: 0`, the browser can't
    // serialise the shorthand, getPropertyValue returns "", and Dark Reader skips the colour.
    const PHYSICAL_BORDER_SHORTHANDS = {
        border: ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
        'border-color': ['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'],
        'border-top': ['border-top-color'],
        'border-right': ['border-right-color'],
        'border-bottom': ['border-bottom-color'],
        'border-left': ['border-left-color'],
    };

    // The colour longhands a rule's own text sets, with the declarations Dark Reader skips marked fromVar.
    function declaredColors(cssText, style) {
        const out = [];
        let unreadableBorder = false;
        for (const { property, value, important } of parseDeclarations(cssText)) {
            const unreadable = PHYSICAL_BORDER_SHORTHANDS[property] && value.includes('var(') && style && style.getPropertyValue(property) === '';
            if (unreadable) unreadableBorder = true;
            if (PHYSICAL_BORDER_SHORTHANDS[property] && (unreadable || unreadableBorder)) {
                const multiple = property === 'border-color' && splitTopLevel(value, ' ').length > 1;
                const color = property === 'border-color' ? (multiple ? null : value) : colorPartOf(value, false) || 'currentcolor';
                if (!color) continue;
                for (const longhand of PHYSICAL_BORDER_SHORTHANDS[property]) out.push({ longhand, value: color, important, fromVar: unreadable });
            } else if (SKIPPED_VAR_SHORTHANDS[property]) {
                const color = property.endsWith('-color') ? value : colorPartOf(value, property === 'text-decoration');
                if (!color) continue;
                for (const longhand of SKIPPED_VAR_SHORTHANDS[property]) out.push({ longhand, value: color, important, fromVar: value.includes('var(') });
            } else if (COLOR_LONGHANDS.has(property)) {
                out.push({ longhand: property, value, important, fromVar: /^\s*(?:rgb|hsl)a?\(/i.test(value) && value.includes('var(') });
            }
        }
        return out;
    }

    // On a horizontal page the logical sides are physical ones, so both names count as one property.
    function physicalAliases(direction) {
        const [start, end] = direction === 'rtl' ? ['right', 'left'] : ['left', 'right'];
        return {
            'border-block-start-color': 'border-top-color',
            'border-block-end-color': 'border-bottom-color',
            'border-inline-start-color': `border-${start}-color`,
            'border-inline-end-color': `border-${end}-color`,
        };
    }

    // A rule whose shorthand the browser can't serialise, such as `border: 1px solid var(--c); border-top: 0`,
    // shows its longhands with empty values (`border-right-color: ;`) and keeps the var() only in the
    // sheet's source text. Those rules are read again from the source.
    const EMPTY_LONGHAND = /(?:^|;\s*)[a-z-]*color:\s*;/i;

    function normalizeSelector(selector) {
        return selector.replace(/\s+/g, '').replace(/'/g, '"');
    }

    // Selector -> the declaration texts of its rules, in source order, from a sheet's source text.
    function indexSource(text) {
        const index = new Map();
        const css = text.replace(/\/\*[\s\S]*?\*\//g, '');
        const visit = (from, to, depth) => {
            let i = from;
            while (i < to) {
                const open = css.indexOf('{', i);
                if (open < 0 || open >= to) return;
                const prelude = css.slice(i, open).trim();
                let depthCount = 0;
                let close = open;
                for (; close < to; close++) {
                    if (css[close] === '{') depthCount++;
                    else if (css[close] === '}' && --depthCount === 0) break;
                }
                if (prelude.startsWith('@')) {
                    if (depth < 4 && /^@(media|supports|layer|container|scope|document)\b/i.test(prelude)) visit(open + 1, close, depth + 1);
                } else {
                    const key = normalizeSelector(prelude.replace(/^[;}\s]+/, ''));
                    if (!index.has(key)) index.set(key, []);
                    index.get(key).push(css.slice(open + 1, close));
                }
                i = close + 1;
            }
        };
        visit(0, css.length, 0);
        return index;
    }

    // The text to read a rule's colours from: its source declarations when its cssText lost them.
    function ruleText(rule, source, seenCounts) {
        const text = rule.style.cssText;
        if (!source || !EMPTY_LONGHAND.test(text)) return text;
        const key = normalizeSelector(rule.selectorText);
        const list = source.get(key);
        if (!list) return text;
        const n = seenCounts.get(key) || 0;
        seenCounts.set(key, n + 1);
        return list[Math.min(n, list.length - 1)];
    }

    // Dark Reader types a variable from its value alone: a colour, or a url() or gradient (inspectVariable in
    // inject/index.js). One that holds a whole shorthand, such as `--stripe: none repeat scroll 0 0 #f0f0f0`
    // used as `background: var(--stripe)`, gets no type, and Dark Reader's override for that background stays
    // empty. Such a variable is defined again with its colours mapped, as the type its uses give it.
    const variableUses = new Map(); // variable name -> Set of types it is used as
    let variableUsesSignature = '';

    function recordVariableUses(rules) {
        walkRules(rules, [], (rule) => {
            const text = rule.style.cssText;
            if (!text.includes('var(--')) return;
            for (const { property, value } of parseDeclarations(text)) {
                if (property.startsWith('--')) continue;
                const type = propertyType(property);
                if (!type) continue;
                for (const m of value.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)) {
                    if (!variableUses.has(m[1])) variableUses.set(m[1], new Set());
                    variableUses.get(m[1]).add(type);
                }
            }
        }, null, 0);
    }

    function untypedShorthandVariable(property, value) {
        if (!property.startsWith('--') || value.includes('var(') || /url\(|gradient\(/i.test(value)) return null;
        if (parseColor(value) || splitTopLevel(value, ' ').length < 2) return null;
        const uses = variableUses.get(property);
        if (!uses || !uses.has('bg')) return null;
        const mapped = mapColorExpression(value, 'bg');
        return mapped === value ? null : mapped;
    }

    // Two passes over the sheet: the first finds the longhands that Dark Reader skipped somewhere in it, the
    // second collects every declaration of those longhands, in cascade order, so the re-emitted rules beat
    // each other exactly as the originals do.
    function collectLayer(rules, source) {
        const tracked = new Set();
        const keyframes = [];
        let needsSource = false;
        let counts = new Map();
        const variables = [];
        walkRules(rules, [], (rule, wrappers) => {
            if (!source && EMPTY_LONGHAND.test(rule.style.cssText)) needsSource = true;
            const text = ruleText(rule, source, counts);
            if (text.includes('--')) {
                for (const { property, value, important } of parseDeclarations(text)) {
                    const mapped = untypedShorthandVariable(property, value);
                    if (mapped) variables.push({ longhand: property, value: mapped, important, custom: true, selector: rule.selectorText, wrappers });
                }
            }
            if (!INTERESTING_RULE.test(text)) return;
            for (const d of declaredColors(text, rule.style)) if (d.fromVar) tracked.add(d.longhand);
        }, (rule, wrappers) => {
            const copy = keyframesCopy(rule);
            if (copy) keyframes.push({ wrappers, css: copy });
        }, 0);
        const entries = variables;
        if (tracked.size === 0) return { entries, keyframes, needsSource };
        const aliases = physicalAliases(getComputedStyle(root).direction);
        for (const logical of [...tracked]) if (aliases[logical]) tracked.add(aliases[logical]);
        counts = new Map();
        walkRules(rules, [], (rule, wrappers) => {
            const text = ruleText(rule, source, counts);
            const perRule = new Map();
            if (INTERESTING_RULE.test(text)) {
                for (const d of declaredColors(text, rule.style)) if (tracked.has(d.longhand)) perRule.set(d.longhand, d);
            }
            for (const longhand of tracked) {
                if (perRule.has(longhand)) continue;
                const value = rule.style.getPropertyValue(longhand);
                if (value) perRule.set(longhand, { longhand, value, important: rule.style.getPropertyPriority(longhand) === 'important' });
            }
            for (const d of perRule.values()) entries.push({ ...d, selector: rule.selectorText, wrappers });
        }, null, 0);
        return { entries, keyframes, needsSource };
    }

    function mappedValue(value, type) {
        const trimmed = value.trim();
        if (COLOR_KEYWORDS.has(trimmed.toLowerCase())) return trimmed;
        return mapColorExpression(trimmed, type);
    }

    // A full copy of an @keyframes rule whose colours run through Dark Reader's variables. Dark Reader never
    // rewrites keyframes (iterateCSSRules has no keyframes branch), and a later rule of the same name wins.
    function keyframesCopy(rule) {
        let changed = false;
        const frames = [];
        for (const frame of rule.cssRules) {
            const declarations = parseDeclarations(frame.style.cssText).map(({ property, value, important }) => {
                const type = propertyType(property);
                let out = value;
                if (type) {
                    const mapped = property === 'background' || property.startsWith('border') || property.startsWith('outline')
                        ? mapColorExpression(value, type)
                        : mappedValue(value, type);
                    if (mapped !== value) changed = true;
                    out = mapped;
                }
                return `${property}: ${out}${important ? ' !important' : ''};`;
            });
            frames.push(`${frame.keyText} { ${declarations.join(' ')} }`);
        }
        if (!changed) return null;
        return `@keyframes ${CSS.escape(rule.name)} { ${frames.join(' ')} }`;
    }

    function buildLayerCss(entries, keyframes) {
        const blocks = [];
        for (const e of entries) {
            let value = e.value;
            if (!e.custom) {
                value = mappedValue(e.value, propertyType(e.longhand));
                if (value === e.value && !COLOR_KEYWORDS.has(e.value.trim().toLowerCase())) continue;
            }
            const body = `${e.longhand}: ${value}${e.important ? ' !important' : ''};`;
            const last = blocks[blocks.length - 1];
            if (last && last.selector === e.selector && last.wrappers === e.wrappers) {
                last.body.push(body);
            } else {
                blocks.push({ selector: e.selector, wrappers: e.wrappers, body: [body] });
            }
        }
        const wrap = (wrappers, css) => wrappers.reduceRight((inner, open) => `${open}\n${inner}\n}`, css);
        const parts = blocks.map((b) => wrap(b.wrappers, `${b.selector} { ${b.body.join(' ')} }`));
        for (const k of keyframes) parts.push(wrap(k.wrappers, k.css));
        return parts.join('\n');
    }

    function rulesSignature(rules) {
        return rules ? `${rules.length}:${rules.length ? rules[0].cssText.length : 0}:${rules.length ? rules[rules.length - 1].cssText.length : 0}` : 'x';
    }

    function isRunNode(n) {
        return n.classList.contains('darkreader') || n.hasAttribute('data-drc-rescued') || n.getAttribute('data-drc') === 'layer';
    }

    // Under a strict Content-Security-Policy, moving a style that GM_addElement made re-applies the policy and
    // switches it off. Once that is seen, styles stay where GM_addElement put them, at the end of <head>.
    let movesBlocked = false;

    // Puts node right after anchor and Dark Reader's nodes for it, and returns the node now in the page.
    function placeAfterRun(anchor, node, attributes) {
        if (movesBlocked) return node;
        let ref = anchor;
        while (ref.nextElementSibling && ref.nextElementSibling !== node && isRunNode(ref.nextElementSibling)) {
            ref = ref.nextElementSibling;
        }
        if (ref.nextElementSibling === node) return node;
        const css = node.textContent;
        ref.parentNode.insertBefore(node, ref.nextSibling);
        if (node.sheet) return node;
        movesBlocked = true;
        debug('the page Content-Security-Policy blocks moved styles; keeping them at the end of <head>');
        node.remove();
        return createStyle(attributes, css);
    }

    // Source text per sheet owner, for rules whose cssText lost their var() declarations.
    const sources = new Map(); // owner -> index | 'pending'

    function sourceFor(owner, sourceText) {
        const known = sources.get(owner);
        if (known && known !== 'pending') return known;
        if (known === 'pending') return null;
        if (sourceText) {
            const index = indexSource(sourceText);
            sources.set(owner, index);
            return index;
        }
        // A <style> can change, so its text is indexed afresh each time.
        if (owner.nodeName === 'STYLE') return indexSource(owner.textContent || '');
        if (owner.nodeName === 'LINK' && owner.href) {
            sources.set(owner, 'pending');
            loadSheetText(owner.href).then((text) => {
                if (!text) {
                    sources.delete(owner);
                    return;
                }
                sources.set(owner, indexSource(text));
                const layer = layers.get(owner);
                if (layer) layer.signature = null;
                scheduleCssPass();
            });
        }
        return null;
    }

    function updateLayer(owner, rules, signature, sourceText) {
        let layer = layers.get(owner);
        const attributes = { class: 'stylus', 'data-drc': 'layer' };
        if (owner.media) attributes.media = owner.media;
        if (layer && layer.signature === signature) {
            if (layer.style) layer.style = placeAfterRun(owner, layer.style, attributes);
            return;
        }
        let result = collectLayer(rules, sources.get(owner) instanceof Map ? sources.get(owner) : null);
        if (result.needsSource) {
            const index = sourceFor(owner, sourceText);
            if (index) result = collectLayer(rules, index);
        }
        const css = buildLayerCss(result.entries, result.keyframes);
        if (!layer) {
            layer = { style: null, signature };
            layers.set(owner, layer);
        }
        layer.signature = signature;
        if (!css) {
            if (layer.style) layer.style.remove();
            layer.style = null;
            return;
        }
        layer.style = placeAfterRun(owner, updateStyle(layer.style, attributes, css), attributes);
    }

    function refreshVariableUses() {
        const sheets = [...document.styleSheets].filter((sh) => !isOwnOrDarkReaderNode(sh.ownerNode) && readableRules(sh));
        const shadows = [...remote.values()].filter((r) => r.state === 'shadow' && r.sheet);
        const signature = sheets.map((sh) => rulesSignature(readableRules(sh))).join('|') + `#${shadows.length}`;
        if (signature === variableUsesSignature) return false;
        variableUsesSignature = signature;
        variableUses.clear();
        for (const sh of sheets) recordVariableUses(readableRules(sh));
        for (const r of shadows) recordVariableUses(readableRules(r.sheet));
        return true;
    }

    function refreshLayers() {
        if (!isDarkReaderDark()) return;
        // When the variables' uses change, every layer is built again.
        if (refreshVariableUses()) for (const layer of layers.values()) layer.signature = null;
        const seen = new Set();
        for (const sheet of document.styleSheets) {
            const owner = sheet.ownerNode;
            if (isOwnOrDarkReaderNode(owner) || !owner.parentNode) continue;
            const rules = readableRules(sheet);
            if (!rules) continue;
            seen.add(owner);
            updateLayer(owner, rules, rulesSignature(rules));
        }
        // Sheets this script could only read through its own fetch, while Dark Reader recoloured them itself.
        for (const [link, record] of remote) {
            if (record.state === 'shadow' && record.sheet && link.isConnected) {
                seen.add(link);
                updateLayer(link, readableRules(record.sheet), `shadow:${link.href}`, record.text);
            }
        }
        for (const [owner, layer] of layers) {
            if (!seen.has(owner)) {
                if (layer.style) layer.style.remove();
                layers.delete(owner);
            }
        }
    }

    // ------------------------------------------------ unreadable stylesheets
    // Dark Reader can't recolour a stylesheet whose rules it can't read: a cross-origin sheet whose server
    // answers Dark Reader's cookie-less fetch with an error (credentials "omit" in background/index.js), or a
    // same-origin URL that redirects to another origin without CORS headers. Tampermonkey's request carries
    // the page's cookies and isn't bound by CORS. When Dark Reader left the sheet as it was, its text goes in
    // as a plain <style> right after the link, which Dark Reader then processes like any other; when Dark
    // Reader did recolour it, the text is parsed privately, only for the layer. The original link stays
    // enabled for its @font-face rules, which only load from the sheet's own origin.

    const remote = new Map(); // link -> { state, style, sheet, tries, firstSeen }
    const textCache = new Map(); // url -> Promise<text|null>
    const LAYER_HINT = /border-block|border-inline|text-decoration|column-rule|@keyframes|(?:rgb|hsl)a?\([^;)]*var\(|border(?:-top|-right|-bottom|-left|-color)?:[^;]*var\(/i;

    function prepareRescuedCss(text, baseUrl) {
        return text
            .replace(/@font-face\s*\{[^}]*\}/gi, '')
            .replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (match, quote, url) => {
                const u = url.trim();
                if (/^(?:data:|blob:|#|[a-z][a-z0-9+.-]*:)/i.test(u)) return match;
                try {
                    return `url("${new URL(u, baseUrl).href}")`;
                } catch (e) {
                    return match;
                }
            })
            .replace(/@import\s+(['"])([^'"]+)\1/gi, (match, quote, url) => {
                try {
                    return `@import "${new URL(url, baseUrl).href}"`;
                } catch (e) {
                    return match;
                }
            });
    }

    function request(url, extra) {
        return new Promise((resolve) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers: { Accept: 'text/css,*/*;q=0.1' },
                timeout: 20000,
                ...extra,
                onload: (res) => resolve(res),
                onerror: (res) => resolve({ error: (res && (res.error || res.statusText)) || 'error' }),
                ontimeout: () => resolve({ error: 'timeout' }),
            });
        });
    }

    function asStylesheet(res) {
        if (!res || res.error || !res.status) return null;
        const type = (/^content-type:\s*([^\r\n;]+)/im.exec(res.responseHeaders || '') || [])[1] || '';
        const text = res.responseText || '';
        if (res.status < 200 || res.status >= 300 || /html/i.test(type) || /^\s*</.test(text)) return null;
        return text;
    }

    // The request goes out as the page's own would: with its cookies and with the page as Referer, which
    // some servers require before they answer. When it still fails, the redirect is followed by hand, since
    // a redirect to a host Tampermonkey hasn't been allowed to reach fails without asking, while a request
    // for that host itself brings up Tampermonkey's per-domain prompt.
    async function fetchCss(url, hops = 0) {
        const headers = { Accept: 'text/css,*/*;q=0.1', Referer: location.href };
        const res = await request(url, { headers });
        const text = asStylesheet(res);
        if (text !== null) return { text, finalUrl: res.finalUrl || url };
        if (hops < 3) {
            const manual = await request(url, { headers, redirect: 'manual' });
            const target = /^location:\s*(\S+)/im.exec((manual && manual.responseHeaders) || '');
            if (target) return fetchCss(new URL(target[1], url).href, hops + 1);
        }
        debug('could not fetch', url, res.error || res.status);
        return null;
    }

    // Imports are fetched too and inlined in their place, wrapped in their media or layer condition, so
    // nothing behind an @import stays out of Dark Reader's reach.
    async function inlineImports(css, depth) {
        if (depth > 3) return css;
        const pattern = /@import\s+(?:url\(\s*)?["']([^"']+)["']\s*\)?\s*([^;]*);/gi;
        const found = [...css.matchAll(pattern)];
        let out = css;
        for (const m of found) {
            const result = await fetchCss(m[1]);
            if (!result) continue;
            let inner = await inlineImports(prepareRescuedCss(result.text, result.finalUrl), depth + 1);
            const condition = m[2].trim();
            const layerMatch = /^layer\(([^)]*)\)\s*(.*)$/i.exec(condition);
            if (layerMatch) {
                inner = `@layer ${layerMatch[1]} {\n${inner}\n}`;
                if (layerMatch[2]) inner = `@media ${layerMatch[2]} {\n${inner}\n}`;
            } else if (condition) {
                inner = `@media ${condition} {\n${inner}\n}`;
            }
            out = out.replace(m[0], inner);
        }
        return out;
    }

    function loadSheetText(url) {
        if (!textCache.has(url)) {
            textCache.set(url, (async () => {
                const result = await fetchCss(url);
                if (!result) {
                    textCache.delete(url);
                    return null;
                }
                return inlineImports(prepareRescuedCss(result.text, result.finalUrl), 0);
            })());
        }
        return textCache.get(url);
    }

    // 'full' when Dark Reader wrote overrides for the sheet, 'empty' when it processed it and wrote none,
    // 'none' when it never got to it.
    function darkReaderSyncFor(link) {
        let n = link.nextElementSibling;
        while (n && isRunNode(n)) {
            if (n.classList.contains('darkreader--sync')) return n.sheet && readableRules(n.sheet)?.length ? 'full' : 'empty';
            n = n.nextElementSibling;
        }
        return 'none';
    }

    const COLOR_DECLARATION = /(?:^|[;{\s])(?:color|background(?:-color)?|border(?:-[a-z]+)*|outline(?:-color)?|fill|stroke|box-shadow|text-shadow|caret-color|column-rule(?:-color)?|text-decoration(?:-color)?)\s*:/i;

    // A sheet listed later than this link would no longer win over the copy when the copy can't sit right
    // after the link.
    function isLastStylesheet(link) {
        const sheets = [...document.querySelectorAll('link[rel~="stylesheet" i], style')].filter((n) => !isOwnOrDarkReaderNode(n));
        return sheets[sheets.length - 1] === link;
    }

    async function handleUnreadableLink(link, record) {
        // An empty override style means Dark Reader read the sheet and found no colours in it, such as a
        // web-font stylesheet, so there is nothing to fetch.
        if (darkReaderSyncFor(link) === 'empty') {
            record.state = 'shadow';
            return;
        }
        record.state = 'pending';
        const text = await loadSheetText(link.href);
        if (!link.isConnected || !isDarkReaderDark()) {
            record.state = 'idle';
            return;
        }
        if (!text) {
            record.state = 'failed';
            if (++record.tries < 3) setTimeout(() => (record.state = 'idle', scheduleCssPass()), record.tries * 5000);
            return;
        }
        const sync = darkReaderSyncFor(link);
        if (sync === 'full' || (sync === 'empty' && !COLOR_DECLARATION.test(text))) {
            record.state = 'shadow';
            record.text = text;
            if (LAYER_HINT.test(text)) {
                try {
                    record.sheet = new CSSStyleSheet();
                    record.sheet.replaceSync(text);
                } catch (e) {
                    record.sheet = null;
                }
            }
        } else if (movesBlocked && !isLastStylesheet(link)) {
            record.state = 'blocked';
            debug('cannot place a copy right after', link.href, 'under this page Content-Security-Policy');
        } else {
            record.state = 'rescued';
            const attributes = { 'data-drc-rescued': link.href };
            if (link.media) attributes.media = link.media;
            const style = createStyle(attributes, text);
            if (movesBlocked) {
                record.style = style;
            } else {
                link.parentNode.insertBefore(style, link.nextSibling);
                if (style.sheet) {
                    record.style = style;
                } else {
                    movesBlocked = true;
                    style.remove();
                    if (isLastStylesheet(link)) {
                        record.style = createStyle(attributes, text);
                    } else {
                        record.state = 'blocked';
                        debug('cannot place a copy right after', link.href, 'under this page Content-Security-Policy');
                    }
                }
            }
        }
        scheduleCssPass();
    }

    // A link is judged only once it has loaded and Dark Reader has had 1.5 s to process it, so a sheet
    // Dark Reader handled itself isn't added a second time.
    function rescueAll() {
        if (!isDarkReaderDark()) return;
        const now = Date.now();
        for (const link of document.querySelectorAll('link[rel~="stylesheet" i]')) {
            if (link.disabled || !link.href || link.hasAttribute('data-drc-empty-href') || /\balternate\b/i.test(link.rel)) continue;
            if (!link.sheet) {
                if (!link.hasAttribute('data-drc-watch')) {
                    link.setAttribute('data-drc-watch', '');
                    link.addEventListener('load', scheduleCssPass, { once: true });
                }
                continue;
            }
            if (readableRules(link.sheet)) continue;
            let record = remote.get(link);
            if (!record) {
                record = { state: 'idle', tries: 0, firstSeen: now, style: null, sheet: null };
                remote.set(link, record);
                setTimeout(scheduleCssPass, 1600);
                continue;
            }
            if (record.state === 'idle' && now - record.firstSeen >= 1500 && loadedAt) handleUnreadableLink(link, record);
        }
        for (const [link, record] of remote) {
            if (!link.isConnected) {
                if (record.style) record.style.remove();
                remote.delete(link);
            }
        }
    }

    // ------------------------------------------------ stuck fallback style
    // While it loads, Dark Reader shows a fallback style that forces dark backgrounds and light text with
    // !important. It removes it once every <link rel="stylesheet"> has fired load or error, but a link with
    // href="" fires neither, so the fallback stays. Such a link loads nothing, so disabling it changes nothing.

    function disableEmptyHrefLinks(scope) {
        const links = scope.matches && scope.matches('link') ? [scope] : scope.querySelectorAll ? scope.querySelectorAll('link') : [];
        for (const link of links) {
            const href = link.getAttribute('href');
            if (/\bstylesheet\b/i.test(link.rel) && href !== null && href.trim() === '' && !link.disabled) {
                link.disabled = true;
                link.setAttribute('data-drc-empty-href', '');
            }
        }
    }

    // While Dark Reader is off, the links go back exactly as the page had them.
    function restoreEmptyHrefLinks() {
        for (const link of document.querySelectorAll('link[data-drc-empty-href]')) {
            link.removeAttribute('data-drc-empty-href');
            link.disabled = false;
        }
    }

    function onHrefChange(link) {
        if (link.hasAttribute('data-drc-empty-href') && (link.getAttribute('href') || '').trim()) {
            link.removeAttribute('data-drc-empty-href');
            link.disabled = false;
        }
    }

    function clearStuckFallback() {
        if (!isDarkReaderDark()) return;
        const fallback = document.querySelector('style.darkreader--fallback');
        if (fallback && fallback.textContent.trim()) fallback.textContent = '';
    }

    // ------------------------------------------------ inverted elements
    // What a page draws on a <canvas>, such as the page of Google Docs or the grid of Google Sheets, is
    // pixels Dark Reader can't recolour, so its site fixes invert those elements with
    // `invert(100%) hue-rotate(180deg) contrast(90%)` (buildInversionRules in inject/index.js). That turns
    // white paper near-black. The companion gives the elements of that rule an SVG colour matrix instead:
    // the same invert and hue-rotate(180deg) as Chrome computes them, then a stretch that puts the dark end
    // on Dark Reader's background colour and the light end on its text colour, so paper becomes the theme's
    // background and ink becomes its text, tint included. Elements whose children Dark Reader inverts back
    // (`X > *`) keep Dark Reader's filter, since the companion's map wouldn't cancel out.

    const CANVAS_FILTER_ID = 'drc-canvas-filter';
    const SVG_NS = 'http://www.w3.org/2000/svg';
    // CSS hue-rotate(180deg), from the luminance weights in the Filter Effects spec.
    const HUE_ROTATE_180 = [[-0.574, 1.43, 0.144], [0.426, 0.43, 0.144], [0.426, 1.43, -0.856]];
    let canvasSvg = null;
    let canvasSheet = null;
    let canvasKey = '';

    // feColorMatrix values. invert then hue-rotate(180deg) is 1 - H*colour, and the stretch
    // background + (text - background) * x makes it out = text - (text - background) * H*colour, per channel.
    function canvasMatrix(background, text) {
        const bg = [background.r, background.g, background.b].map((v) => v / 255);
        const fg = [text.r, text.g, text.b].map((v) => v / 255);
        const rows = [0, 1, 2].map((k) => {
            const span = fg[k] - bg[k];
            return [...HUE_ROTATE_180[k].map((v) => +(-v * span).toFixed(4)), 0, +fg[k].toFixed(4)];
        });
        rows.push([0, 0, 0, 1, 0]);
        return rows.flat().join(' ');
    }

    const CANVAS_SELECTOR = /(?:^|[\s>+~])canvas(?:[.#:[][^\s>+~]*)?$/i;
    const PSEUDO_ELEMENT = /::?(?:before|after|placeholder|marker|selection|first-line|first-letter|backdrop)\b/i;

    // A selector that matches at least one element of 4000 px² or more, such as a formula bar. Icons are
    // left on Dark Reader's own filter: at their size it looks the same, and an SVG filter on every icon
    // makes scrolling slower.
    function matchesLargeSurface(selector) {
        let list;
        try {
            list = document.querySelectorAll(selector);
        } catch (e) {
            return false;
        }
        let n = 0;
        for (const el of list) {
            if (++n > 50) break;
            const rect = el.getBoundingClientRect();
            if (rect.width * rect.height >= 4000) return true;
        }
        return false;
    }

    // The selectors to give the colour map: only on a page whose canvases Dark Reader inverts, those
    // canvases and the large surfaces of the same inversion rules, so they match. Rules are taken only when
    // they invert with a contrast step, and never for elements whose children Dark Reader inverts back.
    function invertedCanvasSelectors() {
        const style = document.querySelector('style.darkreader--invert');
        const rules = style && style.sheet ? readableRules(style.sheet) : null;
        const inverted = [];
        const countered = new Set();
        const visit = (list) => {
            for (const rule of list || []) {
                if (rule instanceof CSSStyleRule) {
                    const filter = rule.style.getPropertyValue('filter');
                    if (!/invert\(/i.test(filter)) continue;
                    for (const selector of splitTopLevel(rule.selectorText, ',')) {
                        if (/>\s*\*$/.test(selector)) countered.add(selector.replace(/\s*>\s*\*$/, ''));
                        else if (/contrast\(/i.test(filter)) inverted.push(selector);
                    }
                } else if (rule.cssRules) {
                    visit(rule.cssRules);
                }
            }
        };
        visit(rules);
        const candidates = inverted.filter((selector) => !countered.has(selector) && !PSEUDO_ELEMENT.test(selector));
        const canvases = candidates.filter((selector) => CANVAS_SELECTOR.test(selector));
        if (canvases.length === 0) return [];
        const surfaces = candidates.filter((selector) => !CANVAS_SELECTOR.test(selector) && matchesLargeSurface(selector));
        return [...canvases, ...surfaces];
    }

    function removeCanvasFilter() {
        if (canvasSvg) canvasSvg.remove();
        if (canvasSheet) canvasSheet.remove();
        canvasSvg = null;
        canvasSheet = null;
        canvasKey = '';
    }

    function refreshCanvasFilter() {
        if (!isDarkReaderDark()) return;
        const selectors = invertedCanvasSelectors();
        const background = parseColor(themeColor('--darkreader-neutral-background', '#181a1b'));
        const text = parseColor(themeColor('--darkreader-neutral-text', '#e8e6e3'));
        if (selectors.length === 0 || !background || !text || !document.body) {
            removeCanvasFilter();
            return;
        }
        const key = `${selectors.join(',')}|${darkReaderHex(background)}|${darkReaderHex(text)}`;
        if (key === canvasKey && canvasSvg && canvasSvg.isConnected && canvasSheet && canvasSheet.isConnected) return;
        canvasKey = key;
        if (!canvasSvg || !canvasSvg.isConnected) {
            canvasSvg = document.createElementNS(SVG_NS, 'svg');
            canvasSvg.setAttribute('data-drc', 'canvas-filter');
            canvasSvg.setAttribute('aria-hidden', 'true');
            canvasSvg.setAttribute('width', '0');
            canvasSvg.setAttribute('height', '0');
            canvasSvg.style.position = 'absolute';
            canvasSvg.style.pointerEvents = 'none';
            const filter = document.createElementNS(SVG_NS, 'filter');
            filter.setAttribute('id', CANVAS_FILTER_ID);
            filter.setAttribute('color-interpolation-filters', 'sRGB');
            filter.appendChild(document.createElementNS(SVG_NS, 'feColorMatrix'));
            canvasSvg.appendChild(filter);
            document.body.appendChild(canvasSvg);
        }
        const matrix = canvasSvg.querySelector('feColorMatrix');
        matrix.setAttribute('type', 'matrix');
        matrix.setAttribute('values', canvasMatrix(background, text));
        // Same selectors under `html`, so the rule outranks Dark Reader's and both being !important is settled.
        const css = `html :is(${selectors.join(', ')}) { filter: url("#${CANVAS_FILTER_ID}") !important; }`;
        canvasSheet = updateStyle(canvasSheet, { class: 'stylus', 'data-drc': 'canvas' }, css);
    }

    // ------------------------------------------------- page-level checks
    // Text whose contrast with what is behind it is under 3:1 gets its own colour made lighter or darker,
    // keeping its hue, until it reaches 4.5:1. An SVG shape with a near-white fill and a different, visible
    // stroke on a dark background is a control body such as a checkbox, which Dark Reader recolours as text
    // because it treats fill as a text colour (textColorProps); it gets Dark Reader's background colour.

    // A fix is an attribute that a stylus sheet of this script styles, never an inline style: Dark Reader
    // copies inline colours into its own --darkreader-inline-* variables, which would outlive an undone fix
    // and be read back as the page's colour.
    const applied = new Map(); // element -> { property: { hoverOwner } }
    const FIX_ATTRIBUTE = { color: 'data-drc-color', fill: 'data-drc-fill' };
    const fixIds = new Map(); // `${property}|${value}` -> id
    let fixSheet = null;

    // data-drc-probe switches transitions off while an element is measured: with a transition on color or
    // fill, the computed value right after a fix is removed is still the fixed one, not the page's.
    function renderFixSheet() {
        const rules = ['html [data-drc-probe]:not(#\\9) { transition: none !important; }'];
        for (const [key, id] of fixIds) {
            const [property, value] = key.split('|');
            rules.push(`html [${FIX_ATTRIBUTE[property]}="${id}"]:not(#\\9) { ${property}: ${value} !important; }`);
        }
        fixSheet = updateStyle(fixSheet, { class: 'stylus', 'data-drc': 'fixes' }, rules.join('\n'));
    }

    function fixIdFor(property, value) {
        const key = `${property}|${value}`;
        let id = fixIds.get(key);
        if (!id) {
            id = `f${fixIds.size + 1}`;
            fixIds.set(key, id);
            renderFixSheet();
        }
        return id;
    }

    // Removes this script's fix from el and returns the page's own computed style, read with transitions off.
    function pageStyleOf(el, property) {
        if (!applied.get(el)?.[property]) return getComputedStyle(el);
        if (!fixSheet) renderFixSheet();
        el.setAttribute('data-drc-probe', '');
        undoFix(el, property);
        const cs = getComputedStyle(el);
        // Reading a property forces the style to settle now, while the probe is still on.
        void cs.color;
        void cs.fill;
        requestAnimationFrame(() => el.removeAttribute('data-drc-probe'));
        return cs;
    }

    function setFix(el, property, value, hoverOwner) {
        let record = applied.get(el);
        if (!record) {
            record = {};
            applied.set(el, record);
        }
        record[property] = { hoverOwner };
        el.setAttribute(FIX_ATTRIBUTE[property], fixIdFor(property, value));
    }

    function undoFix(el, property) {
        const record = applied.get(el);
        if (!record || !(property in record)) return;
        el.removeAttribute(FIX_ATTRIBUTE[property]);
        delete record[property];
        if (Object.keys(record).length === 0) applied.delete(el);
    }

    function undoAllFixes(onlyHoverOwner) {
        for (const [el, record] of [...applied]) {
            for (const property of Object.keys(record)) {
                if (!onlyHoverOwner || record[property].hoverOwner === onlyHoverOwner) undoFix(el, property);
            }
        }
    }

    // The colours behind a node: one for a plain background, every stop for a gradient, null for an image.
    function backgroundOf(cs) {
        const image = cs.backgroundImage;
        const color = parseRgbString(cs.backgroundColor);
        if (image && image !== 'none') {
            if (/url\(/i.test(image)) return { image: true };
            const stops = (image.match(/rgba?\([^)]*\)/gi) || []).map(parseRgbString).filter(Boolean);
            if (stops.length) return { stops, color };
        }
        return { color };
    }

    // Walks a list of nodes from the top layer down, blending translucent backgrounds until an opaque one.
    function backdropFrom(nodes, cache) {
        const layersOnTop = [];
        let base = null;
        for (const node of nodes) {
            if (cache && cache.has(node)) {
                base = cache.get(node);
                break;
            }
            const bg = backgroundOf(getComputedStyle(node));
            if (bg.image) {
                base = { image: true };
                break;
            }
            if (bg.stops) {
                base = { colors: bg.stops.map((s) => (s.a < 1 && bg.color && bg.color.a >= 0.99 ? blend(s, bg.color) : { ...s, a: 1 })) };
                layersOnTop.push(node);
                break;
            }
            if (bg.color && bg.color.a >= 0.99) {
                base = { colors: [{ ...bg.color, a: 1 }] };
                layersOnTop.push(node);
                break;
            }
            layersOnTop.push(node);
        }
        if (!base) base = { colors: [parseColor(themeColor('--darkreader-neutral-background', '#181a1b'))] };
        let result = base;
        for (let i = layersOnTop.length - 1; i >= 0; i--) {
            const node = layersOnTop[i];
            if (!result.image) {
                const bg = backgroundOf(getComputedStyle(node));
                if (!bg.stops && bg.color && bg.color.a > 0 && bg.color.a < 0.99) {
                    result = { colors: result.colors.map((c) => blend(bg.color, c)) };
                }
            }
            if (cache) cache.set(node, result);
        }
        return result;
    }

    function ancestorsOf(el) {
        const nodes = [];
        for (let n = el; n && n.nodeType === 1; n = n.parentElement) nodes.push(n);
        return nodes;
    }

    // What is actually painted behind the element's text, positioned layers included, or undefined when the
    // element is off screen and can't be sampled.
    function backdropAtPoint(el) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1 || rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) return undefined;
        const x = Math.min(Math.max(rect.left + Math.min(rect.width / 2, 12), 0), innerWidth - 1);
        const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1);
        const hits = document.elementsFromPoint(x, y).filter((n) => n !== el && !el.contains(n));
        // elementsFromPoint never returns table rows or row groups, which can carry the background behind
        // a cell's text, so the element's own ancestors that it skipped go back in, in order.
        const ancestors = ancestorsOf(el).slice(1);
        const stack = [];
        let next = 0;
        for (const node of hits) {
            const at = ancestors.indexOf(node, next);
            if (at >= 0) {
                for (let i = next; i < at; i++) if (!hits.includes(ancestors[i])) stack.push(ancestors[i]);
                next = at + 1;
            }
            stack.push(node);
        }
        const own = backgroundOf(getComputedStyle(el));
        return backdropFrom(own.color && own.color.a > 0 ? [el, ...stack] : stack, null);
    }

    const worstContrast = (fg, colors) => Math.min(...colors.map((c) => contrast(blend(fg, c), c)));

    // The same hue made lighter or darker until it reaches the target against every backdrop colour.
    function readableVersion(fg, colors) {
        const hsl = rgbToHsl(fg);
        let best = null;
        for (const direction of [1, -1]) {
            for (let step = 1; step <= 50; step++) {
                const l = hsl.l + direction * step * 0.02;
                if (l < 0 || l > 1) break;
                const candidate = hslToRgb({ ...hsl, l });
                const ratio = worstContrast(candidate, colors);
                if (ratio >= TARGET_TEXT_CONTRAST) {
                    if (!best || step < best.step) best = { color: candidate, step, ratio };
                    break;
                }
            }
        }
        if (best) return toCss(best.color);
        const neutrals = [themeColor('--darkreader-neutral-text', '#e8e6e3'), themeColor('--darkreader-neutral-background', '#181a1b')];
        let fallback = null;
        let fallbackRatio = worstContrast(fg, colors);
        for (const c of neutrals) {
            const parsed = parseColor(c);
            if (parsed && worstContrast(parsed, colors) > fallbackRatio) {
                fallback = c;
                fallbackRatio = worstContrast(parsed, colors);
            }
        }
        return fallback;
    }

    const offscreen = new Set();

    function isMeasurable(el) {
        const rect = el.getBoundingClientRect();
        return rect.width >= 1 && rect.height >= 1 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
    }

    function checkText(el, cache, hoverOwner) {
        if (!isDarkReaderDark()) return;
        if (!hoverOwner && el.matches(':hover')) return;
        const previous = applied.get(el)?.color;
        if (previous && previous.hoverOwner && !hoverOwner) return;
        // A fixed element that can't be measured right now keeps its fix until it can.
        if (previous && !hoverOwner && !isMeasurable(el)) return;
        const cs = pageStyleOf(el, 'color');
        if (cs.visibility !== 'visible' || cs.display === 'none' || parseFloat(cs.opacity) < 0.1 || el.getClientRects().length === 0) return;
        const textFill = cs.webkitTextFillColor;
        if (textFill && parseRgbString(textFill)?.a === 0) return;
        const fg = parseRgbString(cs.color);
        if (!fg || fg.a < 0.4) return;
        const byAncestors = backdropFrom(ancestorsOf(el), cache);
        if (byAncestors.image || worstContrast(fg, byAncestors.colors) >= MIN_TEXT_CONTRAST) return;
        // Ancestors alone can miss a positioned layer painted behind the text, so sample the real point.
        const atPoint = backdropAtPoint(el);
        if (atPoint === undefined) {
            if (!hoverOwner) watchUntilVisible(el);
            return;
        }
        if (atPoint.image || worstContrast(fg, atPoint.colors) >= MIN_TEXT_CONTRAST) return;
        const replacement = readableVersion(fg, atPoint.colors);
        if (replacement) setFix(el, 'color', replacement, hoverOwner);
    }

    function checkSvgShapes(scope, cache) {
        const shapes = scope.querySelectorAll ? scope.querySelectorAll('svg rect, svg circle, svg ellipse, svg path, svg polygon') : [];
        let count = 0;
        for (const shape of shapes) {
            if (++count > 4000) break;
            const cs = pageStyleOf(shape, 'fill');
            const fill = parseRgbString(cs.fill);
            const stroke = parseRgbString(cs.stroke);
            if (!fill || fill.a < 0.6 || luminance(fill) < 0.75) continue;
            if (!stroke || stroke.a < 0.3 || parseFloat(cs.strokeWidth) <= 0) continue;
            // A glyph filled and stroked in the same colour is an icon, not a control body.
            if (contrast(fill, stroke) < 1.5) continue;
            const svg = shape.ownerSVGElement;
            const host = svg && svg.parentElement;
            if (!host) continue;
            const bg = backdropFrom(ancestorsOf(host), cache);
            if (bg.image || Math.max(...bg.colors.map(luminance)) > 0.1) continue;
            setFix(shape, 'fill', themeColor('--darkreader-neutral-background', '#181a1b'));
        }
    }

    function textElements(scope, limit) {
        const out = new Set();
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
            acceptNode: (t) => (t.nodeValue.trim() ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
        });
        let t;
        while ((t = walker.nextNode()) && out.size < limit) {
            const el = t.parentElement;
            if (el && !el.closest('svg, script, style, noscript, textarea, [contenteditable="true"]')) out.add(el);
        }
        if (scope.nodeType === 1 && scope.matches('input, select, button')) out.add(scope);
        if (scope.querySelectorAll) for (const el of scope.querySelectorAll('input:not([type="hidden"]), select')) out.add(el);
        return out;
    }

    // Work in slices so a large page stays responsive.
    const pageQueue = new Set();
    let pageWorkScheduled = false;

    function queuePageCheck(scope) {
        if (!isDarkReaderDark() || !scope) return;
        if (pageQueue.size > 50 && document.body) {
            pageQueue.clear();
            scope = document.body;
        }
        pageQueue.add(scope);
        if (!pageWorkScheduled) {
            pageWorkScheduled = true;
            setTimeout(runPageChecks, 300);
        }
    }

    const schedule = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 500 }) : setTimeout(fn, 16));

    function runPageChecks() {
        pageWorkScheduled = false;
        if (!isDarkReaderDark()) return;
        const scopes = [...pageQueue];
        pageQueue.clear();
        const elements = new Set();
        const cache = new Map();
        for (const scope of scopes) {
            if (!scope.isConnected) continue;
            checkSvgShapes(scope, cache);
            for (const el of textElements(scope, 30000)) elements.add(el);
        }
        // Earlier fixes are checked again, so a fix made in a passing state doesn't outlive it.
        for (const [el, record] of applied) {
            if (record.color && !record.color.hoverOwner && scopes.some((s) => s.contains && s.contains(el))) elements.add(el);
        }
        const list = [...elements];
        let i = 0;
        const slice = (deadline) => {
            const sliceCache = new Map();
            let done = 0;
            while (i < list.length && (deadline ? deadline.timeRemaining() > 2 : done < 300)) {
                checkText(list[i++], sliceCache);
                done++;
            }
            if (i < list.length) schedule(slice);
        };
        schedule(slice);
    }

    // Text below the fold can't be sampled at its point yet, so it is checked as it enters the viewport.
    const visibility = typeof IntersectionObserver === 'function'
        ? new IntersectionObserver((records) => {
            const cache = new Map();
            for (const record of records) {
                if (!record.isIntersecting) continue;
                visibility.unobserve(record.target);
                offscreen.delete(record.target);
                if (record.target.isConnected) checkText(record.target, cache);
            }
        })
        : null;

    function watchUntilVisible(el) {
        if (!visibility || offscreen.has(el)) return;
        offscreen.add(el);
        visibility.observe(el);
    }

    // :hover changes colours without touching the DOM, so check what the pointer is over, and undo those
    // fixes when it leaves.
    let hoverTarget = null;
    function onPointerOver(event) {
        if (!isDarkReaderDark()) return;
        const target = event.target instanceof Element ? event.target.closest('tr, li, a, button, [role="row"], [role="option"], [role="menuitem"], [role="button"], [role="treeitem"]') || event.target : null;
        if (!target || target === hoverTarget) return;
        leaveHoverTarget();
        hoverTarget = target;
        setTimeout(() => {
            if (hoverTarget !== target || !target.isConnected) return;
            const cache = new Map();
            let n = 0;
            for (const el of textElements(target, 300)) {
                if (++n > 300) break;
                checkText(el, cache, target);
            }
        }, 60);
    }

    // The old target's hover fixes go, and its text is checked again in its resting state.
    function leaveHoverTarget() {
        if (!hoverTarget) return;
        const previous = hoverTarget;
        hoverTarget = null;
        undoAllFixes(previous);
        queuePageCheck(previous);
    }

    // relatedTarget is also null when the pointer moves into an iframe, so only an exit at the window's
    // edge counts as leaving.
    function onPointerOut(event) {
        if (event.relatedTarget) return;
        const { clientX: x, clientY: y } = event;
        if (x <= 0 || y <= 0 || x >= innerWidth - 1 || y >= innerHeight - 1) leaveHoverTarget();
    }

    // Text checked before Dark Reader recoloured it would keep a verdict from the uncoloured page, so the
    // page is checked again once Dark Reader's own styles stop changing, at most every 3 s.
    let darkReaderRecheckTimer = null;
    let lastDarkReaderRecheck = 0;
    function scheduleDarkReaderRecheck() {
        if (darkReaderRecheckTimer || !wasActive) return;
        const wait = Math.max(1200, 3000 - (Date.now() - lastDarkReaderRecheck));
        darkReaderRecheckTimer = setTimeout(() => {
            darkReaderRecheckTimer = null;
            lastDarkReaderRecheck = Date.now();
            if (!isDarkReaderDark()) return;
            refreshLayers();
            refreshCanvasFilter();
            queuePageCheck(document.body);
        }, wait);
    }

    // ----------------------------------------------------------- lifecycle

    let loadedAt = 0;
    let cssPassScheduled = false;
    function scheduleCssPass() {
        if (cssPassScheduled) return;
        cssPassScheduled = true;
        setTimeout(() => {
            cssPassScheduled = false;
            if (!isDarkReaderDark()) return;
            if (loadedAt && Date.now() - loadedAt > 2500) clearStuckFallback();
            rescueAll();
            refreshLayers();
            flushRegistry();
            refreshCanvasFilter();
            queuePageCheck(document.body);
        }, 250);
    }

    function deactivate() {
        for (const layer of layers.values()) if (layer.style) layer.style.remove();
        layers.clear();
        for (const record of remote.values()) if (record.style) record.style.remove();
        remote.clear();
        if (registry.style) registry.style.remove();
        registry.style = null;
        undoAllFixes();
        if (fixSheet) fixSheet.remove();
        fixSheet = null;
        fixIds.clear();
        hoverTarget = null;
        if (visibility) for (const el of offscreen) visibility.unobserve(el);
        offscreen.clear();
        restoreEmptyHrefLinks();
        removeCanvasFilter();
        sources.clear();
        for (const el of document.querySelectorAll('[data-drc-watch]')) el.removeAttribute('data-drc-watch');
    }

    let wasActive = false;
    let everActive = false;
    function onDarkReaderState() {
        const active = isDarkReaderDark();
        if (active) everActive = true;
        if (active && !wasActive) {
            disableEmptyHrefLinks(document);
            scheduleCssPass();
        }
        if (!active && wasActive) deactivate();
        wasActive = active;
    }

    new MutationObserver(onDarkReaderState).observe(root, { attributes: true, attributeFilter: ['data-darkreader-mode', 'data-darkreader-scheme'] });

    new MutationObserver((mutations) => {
        let cssChanged = false;
        let darkReaderChanged = false;
        const isDarkReaderStyle = (node) => node && node.nodeType === 1 && node.classList.contains('darkreader');
        for (const m of mutations) {
            if (m.type === 'childList') {
                if (m.target.nodeName === 'STYLE' && !isOwnOrDarkReaderNode(m.target)) cssChanged = true;
                if (isDarkReaderStyle(m.target)) darkReaderChanged = true;
                for (const node of m.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    if (wasActive || !loadedAt) disableEmptyHrefLinks(node);
                    if (isDarkReaderStyle(node)) darkReaderChanged = true;
                    if (isOwnOrDarkReaderNode(node)) continue;
                    if (node.matches('style, link') || node.querySelector('style, link[rel~="stylesheet" i]')) cssChanged = true;
                    if (wasActive && document.body && document.body.contains(node)) queuePageCheck(node);
                }
                for (const node of m.removedNodes) {
                    if (node.nodeType === 1 && node.matches && node.matches('style, link')) cssChanged = true;
                }
            } else if (m.type === 'characterData') {
                const parent = m.target.parentElement;
                if (parent && parent.nodeName === 'STYLE' && !isOwnOrDarkReaderNode(parent)) cssChanged = true;
                if (isDarkReaderStyle(parent)) darkReaderChanged = true;
            } else if (m.type === 'attributes') {
                if (m.attributeName === 'href' && m.target.nodeName === 'LINK') {
                    onHrefChange(m.target);
                    cssChanged = true;
                } else if (m.attributeName === 'class' && wasActive) {
                    queuePageCheck(m.target);
                }
            }
        }
        if (cssChanged && wasActive) scheduleCssPass();
        if (darkReaderChanged) scheduleDarkReaderRecheck();
    }).observe(document, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class', 'href'] });

    // CSS-in-JS libraries add rules through the CSSOM without touching the DOM, so look again now and then.
    let ticks = 0;
    setInterval(() => {
        ticks++;
        if (wasActive && (ticks < 15 || ticks % 5 === 0)) {
            refreshLayers();
            flushRegistry();
        }
    }, 2000);

    document.addEventListener('pointerover', onPointerOver, { passive: true, capture: true });
    document.addEventListener('pointerout', onPointerOut, { passive: true, capture: true });
    window.addEventListener('load', () => {
        loadedAt = Date.now();
        setTimeout(clearStuckFallback, 2500);
        setTimeout(scheduleCssPass, 1700);
        setTimeout(() => queuePageCheck(document.body), 4000);
        // On a page Dark Reader never darkens, the links go back as they were.
        setTimeout(() => {
            if (!everActive) restoreEmptyHrefLinks();
        }, 5000);
    });
    disableEmptyHrefLinks(document);
    onDarkReaderState();
})();
