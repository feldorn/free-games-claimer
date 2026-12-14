# Panel themes

The control panel's look is a theme. Pick one, adjust it, or write your own
in **Settings → Appearance**.

<p align="center">
<a href="../assets/panel-appearance.png" target="_blank"><img alt="Settings → Appearance theme picker" src="../assets/panel-appearance.png" width="800"/></a>
</p>

## Picking a theme

**Settings → Appearance** shows every theme as a card with a small preview.
Click **Use** to switch; the panel restyles at once and remembers the choice
(`panel.theme` in `data/config.json`, or the `PANEL_THEME` env var). The
login page uses the same theme.

Built-in themes:

| Theme | Look |
|---|---|
| **Default** | The original navy and teal. |
| **Minimal dark** | Neutral near-black greys with color reserved for status. Palette by @thedavidweng (from PR #204). |
| **Daylight** | A light theme in the colors of GitHub's Primer design system ([primer/primitives](https://github.com/primer/primitives), MIT). |
| **Catppuccin Frappé** | Soft slate-blue pastels ([catppuccin/palette](https://github.com/catppuccin/palette), MIT). |
| **Gruvbox Material** | Warm retro browns and muted earth tones ([sainnhe/gruvbox-material](https://github.com/sainnhe/gruvbox-material), MIT, based on morhetz/gruvbox). |

**Reset to default** switches back to the original look.

### If a theme makes the panel unreadable

Open the panel with `?theme=default` on the end of its address, for example
`http://your-host:7080/?theme=default`. That one visit uses the default look,
so you can go to **Settings → Appearance** and pick or fix a theme. Deleting
the theme that's in use also falls back to the default.

## Making your own (editor)

Click **Customize** on any theme card. The whole panel previews your changes
live; nothing is saved until **Save and use**.

- **Colors.** Ten colors drive everything: background, text, borders,
  accent (main buttons, links, OK marks), danger (errors, logged out),
  warning (pending, paused), info, secondary badges, the title, and status
  text ("Logged in as…", which follows the accent unless you set it). Every
  other shade (hover states, tinted banners, dim text, borders between
  rows) is worked out from these, so a light background turns the tinted
  banners light as well.
- **Text.** Font, monospace font (logs, codes) and overall text size.
- **Shape.** Corner roundness, from square to extra round.
- **Fine-tuning.** **Show all colors** lists every individual color the
  panel uses; change any one of them on its own. **Custom CSS** adds your
  own rules after everything else.

Editor themes are saved as `data/themes/<name>.json`.

## Writing a theme by hand (CSS)

Click **New CSS theme**, or drop a `.css` file into `data/themes/`. It shows
up as a card (named after its first-line comment, `/* Theme: My theme */`,
or the file name). The file loads after the panel's own styles, so it can
override any token or rule:

```css
/* Theme: Ocean */
:root {
  --surface-8: #0b1d2a;   /* page background */
  --text-25: #e6f1f8;     /* main text */
  --accent-13: #2bb3c0;   /* accent */
  --brand: #2bb3c0;       /* title */
  --font-ui: 'Inter', system-ui, sans-serif;
  --font-scale: 1.05;     /* text size multiplier */
  --radius-md: 2px;
}
.btn { text-transform: uppercase; letter-spacing: 0.02em; }
```

Some elements set styles inline; use `!important` to override those.

### Tokens

Every color, font, text size and corner radius the panel uses is a CSS
custom property. The full list with default values is in
[`src/panel/theme-tokens.js`](../src/panel/theme-tokens.js), and the editor's
**Show all colors** view lists them grouped. The names follow a pattern:

| Token | What it is |
|---|---|
| `--surface-N` | Backgrounds: page, header, cards, inputs. `--surface-8` is the page. |
| `--border-N` | Borders and dividers. `--border-8` is the most common. |
| `--text-N` | Text, dimmest to brightest. `--text-25` is the main text. |
| `--on-N` | Dark text on colored buttons and badges. |
| `--on-danger` | Label text on solid red buttons (Stop, Login). |
| `--accent-N` | Green accent, dark tints to light text. `--accent-13` is the main one. |
| `--danger-N` | Red. `--danger-12` is the main one. |
| `--warn-N` | Amber / yellow. `--warn-12` is the main one. |
| `--info-N` | Light blue informational text. |
| `--violet-N` | Purple secondary badges. |
| `--brand` | The panel title. |
| `--ok-text` | "Logged in" / success status text. |
| `--overlay-aNN` | Black overlays behind modals (NN% opacity). |
| `--font-ui`, `--font-mono` | Font stacks. |
| `--font-scale` | Multiplies every font size (1 = normal). |
| `--radius-xs` … `--radius-2xl` | Corner radii (3, 4, 6, 8, 10, 12px). |

Within a family, `N` counts from darkest to lightest. `-aNN` names are
translucent versions.

Token names can change between releases as the panel grows. Themes made in
the editor keep working, because they store only the few colors you chose and
work out the rest each time. Hand-written CSS may need a touch-up after a
big panel update.
