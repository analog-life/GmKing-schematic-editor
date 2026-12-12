# Schematic Project Guidelines

These rules apply to the independent schematic library, standalone Web workspace, and Obsidian plugin.

## Maintenance

- The release baseline is `1.0.1-beta`. Start by checking the branch, Git status, and existing changes. In the Analog Tools workspace, read `docs/schematic-editor/handoff.md` from the outer repository.
- Make the smallest change that fully resolves the request. Use the existing entry points and shared models. Keep unrelated refactors, formatting, dependency upgrades, schema changes, and generated artifacts out of the patch.
- Run the focused checks for the behavior you changed, including affected hosts. Expand coverage for shared paths or release work. Report the checks you ran and any scenarios you could not verify.
- Keep Web assets local and relative-path safe. Preserve lazy MathJax and JointJS chunk cache stability. Sync `app/schematic/` in the outer repository only when site release work is in scope.

## Web visual design

Approved 2026-12-13 for the standalone Web editor, site edition and manual. Keep the three-pane workspace, Options theme control, system default and local preferences. Use local theme variables, sans-serif UI text, borderless toolbar buttons, fine group dividers and tinted active states.

| Role | A · Light | C · Dark |
|---|---|---|
| Accent and footer icons | `#205FEA` | `#55DFBD` |
| Page and site strip | `#F4F7FB` | `#141A21` |
| Panels and tool status bar | `#FFFFFF` | `#191F28` |
| Drawing surface | `#FDFEFE` | `#10151C` |
| Dividers | `#E0E6EF` | `#2C3845` |
| Primary text | `#1B283C` | `#E3EAF0` |
| Straight grid lines | `#E7ECF3` | `#24303D` |
| Site strip text | `#566981` | `#A2B1C4` |
| Site strip links | `#384E69` | `#CFDAE7` |
| Site strip top rule | `#DCE4EF` | `#303B49` |

Use continuous horizontal and vertical grid lines in both themes. Preserve snapping, symbol geometry, export appearance, document semantics and all editing and analysis behavior.

The Analog Tools site shell owns the shared two-level bottom bar. Keep the editor's live status and log above the site strip. Only the open-source credit and privacy copy vary by tool. Link [GmKing Schematic Editor](https://github.com/KingsAnalog/GmKing-schematic-editor), credit RarityBrown and the MIT license, and explain browser-local storage. The shell supplies copyright and both registration links. The lower strip alone is 34 px high on desktop with 12 px text, 22 px padding on each side and a 1 px top rule. Wrap registration details first and let the strip scroll with the page on phones. Keep this strip out of standalone, portable, library and Obsidian outputs.

## Architecture

- Keep editor UI and host adapters, schematic document and connectivity models, rendering, and symbolic analysis in separate modules. Keep renderer-specific details in rendering modules; do not put JointJS cell construction, SVG serialization, or symbolic analysis into catalog definitions.
- The interactive schematic editor uses JointJS. Do not replace it with hand-written Canvas rendering unless the architecture is explicitly revisited.
- Keep the portable core independent from browser storage, DOM globals, and ADChelper application modules.
- Reuse the shared component visual model for the JointJS editor, readonly viewer, and SVG export so the same component has consistent geometry across hosts.

## Document and connectivity model

- Schematic Editor is in closed beta. Document formats may change directly without legacy import compatibility or migrations. Update current readers, writers, validation, and tests together, and revisit this policy before public release.

- Every component definition must declare explicit pins with stable IDs, labels, and roles. Preserve those IDs in saved documents and netlists.
- Component values and editable display settings are part of the document model. Serialize them through the document codec and preserve them when changing component variants or hosts.
- All component positions, pin endpoints, and wire nodes snap to the 10 px grid (`GRID_SIZE`). Symbol geometry uses a separate 20 px design unit (`SYMBOL_GRID_SIZE`); changing snapping density must not resize symbols. Wire geometry may use either `orthogonal` or `freeAngle` through the existing `routeMode` field; do not introduce a second wire data shape.

## Editor interaction

- Preserve the existing selection, placement, and wiring conventions.
- User-editable state must provide Undo and Redo. Reuse the shared history utilities where practical, expose toolbar controls, and support `Ctrl/Cmd+Z`, `Ctrl/Cmd+Shift+Z`, and `Ctrl/Cmd+Y` while preserving native text editing inside focused inputs.
- Host integrations must preserve the host's history semantics. Obsidian Markdown editing uses its CodeMirror history; the embedded schematic editor must not create a competing history stack for the same document change.

## Formula display

- Use MathJax for UI formula display. Prefer TeX in `\(...\)` or `\[...\]` and call `packages/schematic/src/shared/mathjax.ts` after inserting or updating formula DOM. Avoid hand-written HTML subscripts for mathematical definitions.

## Symbols and rendering

- New symbol definitions should use the shared terminal-class geometry helpers in `packages/schematic/src/schematic/catalog.ts` so two-, three-, and four-terminal parts keep consistent pin spacing and graphic scale.
