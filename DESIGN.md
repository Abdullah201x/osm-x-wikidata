# Design

OSM × Wikidata uses the road signs shared by saudiosm.org, Manara and Undermapped
Places. The shared rules and the meaning of each sign are in `DESIGN.md` of the
saudiosm.org repository. This file covers only what is specific to this tool.

`css/signs.css` and `css/signs/` are copied unchanged from that repository. Change
them there first, then copy. Everything else is in `css/style.css`.

## Idea

The tool joins two databases, so the page shows the join. A place's Wikidata ID and
its OSM element are two **route shields** with a road between them (`linkPairHtml()`
in `js/tools.js`):

| Road | Meaning |
| --- | --- |
| Solid | Linked |
| Dashed orange | A candidate that waits for review |
| Dashed brown | The link back from Wikidata is missing |
| Cut by a red bar | The tag is broken, in conflict or needs review |
| None, with an empty shield | Not in OSM |

The road repeats the status in words next to it, so it is hidden from screen readers.

## Colour

`--sign` is `--wikidata` (`#74452a`). Brown marks the tool's name, the main action
and what is linked. Ink marks a selected choice.

| Token | Value | Forward | Reverse QA |
| --- | --- | --- | --- |
| `--linked` | `#74452a` | Linked | Missing back-link |
| `--backlink-low` | `#b98a63` | | Missing back-link, less certain |
| `--candidate` | `#e07a00` | Candidate | Conflict |
| `--missing` | `#c8102e` | Not in OSM | Broken tag |
| `--gap` | `#7d888f` | | Review gap |

- Map dots, cluster rings and the map key use the same tokens (`.dot--*`, `.ring--*`).
- Orange is never a text colour: it fails 4.5:1 on white. Use ink text with a dot.
- Text on a red tint uses `#8f0a1f` or `#b00d26`.

## Layout

- **Side panel, map, place panel**, side by side. Nothing floats over the map except
  the base map choice, the zoom buttons and the batch sign.
- The place panel is hidden while empty. Its order is: what it is, the evidence, the
  decision, then background and other tools.
- Under 1180px the place panel covers the side panel. Under 900px the tool is
  read-only. Under 769px the map stays on top and the panels scroll below it.
- Clusters are white plates with the count and a ring that shows the share of each
  status inside. Size shows the count, colour never does.
- The base map is light by default. Satellite and dark are choices.

## Type

- Signs, headings and buttons: Overpass with Noto Kufi Arabic, bold.
- Text: IBM Plex Sans Arabic. IDs, tags and coordinates: JetBrains Mono, left to right.
- Nothing is smaller than 13px, except the map attribution. Digits are Western.

## Rules

- One main action per workspace carries a sign (`.btn-review-next`).
- Buttons that publish are brown (`.btn-direct-link`, `.btn-wd-claim`, `.btn-osm-repair`).
  All others are white with an ink border.
- Icons come from the sprite in `index.html`: `${icon("NAME")}` in templates. They are
  decorative; the words carry the meaning. No emoji.
- Keep icons outside `data-i18n` elements: the language switch replaces their text.
- No inline `style` attributes: the CSP blocks them. Use classes or SVG attributes.
- Use logical properties. Keep the visible focus outline and 44px touch targets.
- No gradients as decoration, glass, glow or idle animation.
