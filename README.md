# My Dark Reader Scripts

A dark theme for Chrome that makes sites look like react.dev's dark mode. It has two parts:

- `dark-reader-settings.json` - settings for the [Dark Reader](https://chromewebstore.google.com/detail/eimadpbcbfnmbkopoojfekhnkhdbieeh) extension, with react.dev's colours
- `dark-reader-companion.user.js` - a [Tampermonkey](https://chromewebstore.google.com/detail/dhdgffkkebhmkfjojejmpbldmpobfkfo) userscript that fixes the places where Dark Reader leaves a page white or unreadable

## Setup

1. Install Dark Reader and Tampermonkey from the Chrome Web Store.
2. Open `chrome://extensions`, open Tampermonkey's details and turn on "Allow User Scripts" (Chrome 138 and later). On older Chrome, turn on "Developer mode" at the top right instead.
3. Click the Dark Reader icon, then "All settings", "Advanced" and "Import Settings", and pick `dark-reader-settings.json`. This replaces any Dark Reader settings already there.
4. Click the Tampermonkey icon, then "Create a new script". Replace the template with the text of `dark-reader-companion.user.js` and save with Cmd+S (Ctrl+S on Windows).
5. Dark Reader is on only for the sites in its list. Add a site with Alt+Shift+A, or from the Dark Reader icon.
6. If Google Docs or Sheets look pure black and white, Dark Reader is using its built-in Filter setting for them, which inverts the whole page. On a Google doc, open the Dark Reader popup and switch off "Only for docs.google.com", so the page uses this theme.

The first time the companion fetches a stylesheet from a new host, Tampermonkey asks for access. Choose "Always allow domain".

## The theme

| Setting | Value | Taken from react.dev |
|---|---|---|
| Background | `#23272F` | page background |
| Text | `#F6F7F9` | main text |
| Contrast | `100` | keeps both colours exact |
| Selection | `#149ECA` | accent blue |
| Scrollbar | not set | Chrome draws its own dark scrollbar |

Dark Reader builds every other colour on a page from the background and text colours.

## What the companion fixes

It runs on every site, acts only while Dark Reader's dark theme is on, and has no rule for any one site. Each part covers one gap in [Dark Reader's engine](https://github.com/darkreader/darkreader):

- Stylesheets Dark Reader can't read, such as ones behind a login or behind a redirect without CORS headers. The companion fetches them with the page's cookies and hands them to Dark Reader.
- Dark Reader's loading style, which stays on when a page has a `<link>` with an empty `href`.
- Colours inside `var()` that Dark Reader skips, in logical borders such as `border-block`, in `rgb(... / var(--opacity))` as Tailwind writes it, and in variables that hold a whole `background` value.
- `@keyframes` colours, which Dark Reader never changes.
- Checkbox and radio bodies drawn in SVG, which stay white.
- Text left under 3:1 contrast. Its colour is made lighter or darker, with the same hue, until it reaches 4.5:1.
- Pages drawn on a `<canvas>`, such as Google Docs and Sheets. Dark Reader inverts those, which turns white paper near-black. The companion maps them so paper takes the theme background and text the theme text colour, with hues kept.

Every colour the companion sets comes from Dark Reader's own colour mapping, so it follows whatever theme Dark Reader has. With Dark Reader off, it removes everything it added.

Tested with Dark Reader 4.9.135 and Tampermonkey 5.5 in Chrome.
