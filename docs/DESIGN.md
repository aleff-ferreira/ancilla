# Design System

This specification defines the visual tokens, typography, layout structure, and motion behavior for Ancilla across desktop and web targets ([PRODUCT.md](PRODUCT.md)).

## Visual Palette

Ancilla uses low-chroma forest neutral surfaces paired with emerald brand tokens (`--brand*`) and blue execution indicators (`--accent*`). Light and dark appearances follow system preferences by default and maintain >=4.5:1 text contrast after overlay compositing.

| Token Role | CSS Custom Property | Light Value | Dark Value |
| --- | --- | --- | --- |
| Primary Canvas | `--bg` | `oklch(0.981 0.0045 176)` | `oklch(0.153 0.0145 179)` |
| Recessed Sidebar | `--bg-sidebar` | `oklch(0.953 0.007 178)` | `oklch(0.129 0.012 184)` |
| Plate | `--bg-raised` | `oklch(0.998 0.0008 176)` | `oklch(0.198 0.019 176)` |
| Well | `--bg-sunken` | `oklch(0.948 0.0065 178)` | `oklch(0.124 0.0125 182)` |
| Primary Foreground | `--fg` | `oklch(0.185 0.014 176)` | `oklch(0.955 0.008 165)` |
| Muted Text | `--fg-muted` | `oklch(0.41 0.015 175)` | `oklch(0.782 0.012 172)` |
| Subtle Text | `--fg-subtle` | `oklch(0.473 0.015 175)` | `oklch(0.682 0.014 175)` |
| Brand Action | `--brand` / `--brand-fg` | `oklch(0.505 0.125 168)` / white | `oklch(0.79 0.165 164)` / `oklch(0.15 0.025 172)` |
| Brand Link Text | `--brand-text` | `oklch(0.43 0.115 167)` | `oklch(0.84 0.145 166)` |
| Live Runtime | `--accent` / `--accent-text` | `oklch(0.55 0.19 257)` / `oklch(0.482 0.18 257)` | `oklch(0.552 0.18 257)` / `oklch(0.76 0.12 252)` |
| Work in Flight | `--cyber` | `oklch(0.54 0.135 204)` | `oklch(0.76 0.135 200)` |
| Verification | `--ion` | `oklch(0.56 0.14 276)` | `oklch(0.75 0.135 278)` |
| Attention / Fail / Pass | `--warn*` / `--danger*` / `--ok*` | Amber 70 / Red 27 / Green 150 | Amber 75 / Red 25 / Green 155 |

Selection highlights (`--selection-bg`, `--selection-line`) and focus outlines (`--focus-ring`) remain independent from semantic status tints. Every text token keeps at least 4.8:1 against every surface it can sit on, hover and pressed overlays included.

## Typography & Scale

- **UI Interface:** `Inter Variable` (11–20 px modular scale; 15 px at `1.65` line height for transcript prose inside a `728 px` track, with `tabular-nums` for changing figures).
- **Code & Diffs:** `JetBrains Mono Variable`.
- **Display Headings:** `Fraunces Variable` at `26 px` / `34 px` for onboarding, empty states, and Crew summary headlines.

Fonts are packaged locally so desktop and offline renders stay uniform across platforms.

## Spatial Layout & Surfaces

- **Sidebar & Top Bar:** `284 px` resizable sidebar (`220–480 px`, `Ctrl/Cmd+B`) paired with a consistent `48 px` header bar across primary views and configurable zoom (`70%–200%`).
- **Transcript Column & Dock:** Aligned `776 px` outer track (`728 px` content width) keeping messages, approval cards (`16 px` radius), and the composer (`14 px` radius) flush.
- **Crew Card & Panel:** Thread-scoped live progress cards in the dock (`44 px` collapsed summary bar with segmented step/phase spine) and a `520 px` (`400–800 px`) docked/overlay Crew panel tracking multi-agent timelines, KPI metrics, deterministic 5x5 agent sigils, and saved-progress notices.

## One Light

Everything is lit by one lamp, above and to the left. A surface says how high it stands by how it answers that lamp, and all of `apps/web/src/theme.css` follows from it.

| Material | Class or token | How the light tells it |
| --- | --- | --- |
| Plate: a raised card | `.plate`, with `data-tone` for its state | A one-pixel edge, bright at the upper left and nearly gone at the lower right (`--edge-a` to `--edge-d`), a faint sheen, a contact shadow |
| Plate you can press | `.plate-press` | Rises a pixel to meet the pointer, sinks under it |
| Well: a field, a box you only read | `shadow-well` | Shaded under its upper lip, lit on its lower one. That is its edge, so a border on it stays transparent unless it says something |
| Groove: what parts two rows | `.groove-t`, `.groove-b`, `.grooves` | A dark line with a lit line under it |
| Key: anything you press | `.key` with `key-primary`, `key-secondary`, `key-ghost`, `key-danger` | A small solid. A press takes its shadow away |
| Choice: one of several | `.choice`, `data-on` | Cut into the surface until chosen, then raised and lit from below |
| Glass: menus, notices, headers | `.ancilla-surface-glass` | The same edge, and a body that its light tints |
| Slab: windows | `.modal-pop.ancilla-surface-glass` | Solid, a shade below the plates that lie on it |

No glass blurs what is behind it. At the thickness that text needs, nobody would see it, and a blur is paid for on every frame that anything near it moves. Only the scrim behind a window blurs the page.

## Light as Signal

Light that moves means that something happened. Nothing in the interface moves to look busy, and no picture of work is drawn that the runtime did not report.

- **Orchestrator field** (`rendering/photon/synaptic.ts`, `model/orchestratorField.ts`). The field compares each run with the one before it and turns the differences into events: a dispatch sends a pulse from the Lead to the agent's port; an artifact sends one onward to whoever reads it, also within one wave; verification travels in violet (`--ion`), and its path ends the darker the worse the check came out; a contradiction is a broken line between one agent of each side, the nearest two on screen, for as long as it is open, red if it is severe and amber otherwise; an aborted path goes dark. A pulse arrives before its target lights. Between events the paths are still.
- **Who did what** (`model/orchestrator.ts`). The Lead is lit, named and listed only where it was asked to plan or to write. Only what the answer is made of runs into Synthesis, not the versions that a team holds back or sets aside. The ring around Synthesis fills to the convergence the run reports, amber while a contradiction or a fault line is open. Its core says CONVERGED only of a run that reports it, CONFLICTED where somebody still says the contrary, and FINISHED of any other completed run. A change during a run lights the Lead, and goes on to the agents only if it changes what they may access.
- **Crew** (`components/crew/`). A cell at work is a dim guide with a pulse turning about in it. Waiting and stale cells keep their pulse where it stopped. Finished lanes on the timeline are solid rods, and the present is where they are still being made: a lane at work ends there in a front that flares once for every event or call its agent reports. A silent lane, or one that waits for you, has none.
- **Lattice** (`rendering/substrate.ts`). The dots behind a thread are a damped lattice. Sending a message sets off one wave from where it happened, and so does a request when it is first seen, not when its thread is opened again. The canvas holds memory only while a wave does.
- **Voice** (`drawAcousticRibbon2D`). A string held at both ends. Each of the eight measured bands drives one of its modes, in the color of whoever is speaking. In silence it is a straight line and asks for no frames.
- **Loader.** The mark as a die, with light crossing it. The loops have unrelated lengths, so the whole never visibly repeats.

## Companions

A studio companion is a solid built from its own artwork. Relief maps, estimated offline from the art and shipped as a lazily loaded chunk, give the shader a height for every pixel; it marches that surface under the interface's lamp, with contact shadow, reflections and a machined stand. The drawing, silhouette and colors stay the artist's. Sigils (`halo`, `optic`, `cipher`) are signed distance fields with real parts at real depths.

Each assistant has one `CompanionMind` and as many `CompanionBody` springs as places it appears. The mind keeps the rhythm (blinks, glances, breath) so the same character is alive everywhere at once. Mood belongs to the body, because it says what that place knows: the thread's companion reflects the thread. Gaze follows the pointer, and turns to a notice or request when one arrives.

## Motion

Things have mass. What you touch responds at once and settles on a spring; what leaves goes faster than it came.

| Token | Length | For |
| --- | --- | --- |
| `--spring-snap` | `--t-snap`, 400 ms | Keys, switches, the mark on a chosen row |
| `--spring-glide` | `--t-glide`, 500 ms | Markers that travel, menus, notices |
| `--spring-settle` | `--t-settle`, 610 ms | Panels and large surfaces |

- A group of choices has one marker, which travels to what is chosen (`components/ui/glide.ts`). It keeps to its row when the row is only pushed along or scrolled, and is cut off where the row is. When nothing is chosen it gives up its place, so it never keeps a list longer than its rows.
- A message sent from Home takes the composer with it to the thread (`app/travel.ts`), through a view transition where the platform has them. Only the composer is a picture on the way: the thread is there at once and can be pressed. A machine that was behind with its frames in the last minutes, or that once took too long to set out, opens the thread without a journey.
- What opens grows out of what opened it. A long list sinks at the edge it goes on past, by as much as there is more of it, up to 30 px and a fifth of its height. It does not while the focus shows in it, in forced colors, or where the platform has no scroll-driven animations.
- Fades and color changes keep the `cubic-bezier(0.23, 1, 0.32, 1)` ease under `300 ms`, `440 ms` for a completed plan step and `260 ms` for disclosures. Digit rolls debounce inside a `700 ms` window, and spinners stop when a stream goes stale.

## What It May Cost

Local inference comes first. The interface draws less when a model needs the machine, and nothing when nothing changes.

- **One stage** (`rendering/photon/stage.ts`). A single WebGL2 context draws every lit surface in high dynamic range and copies each into its own 2D canvas. It releases its memory when idle. WebGPU is only probed where WebGL2 is missing. Without either, on a software renderer, or where the browser puts its pages together on the CPU and every copy has to wait for the picture to come back (the stage times its copies to find out), the same scenes are drawn in Canvas2D. The Linux app makes such a case of WebKitGTK before 2.52, which its AppImage brings along: it keeps canvases in main memory there, because that WebKitGTK ends the page otherwise (`apps/desktop/src-tauri/src/linux_page.rs`).
- **One loop** (`rendering/scheduler.ts`). One frame request at a time serves every surface. It stops when nothing is active, visible and moving. Slow frames lower resolution and quality, and steady ones restore them.
- **Stepping aside** (`app/LightGovernor.tsx`). While a local model loads, answers or has a queue, surfaces draw at half rate and at most medium quality, and the page sets `data-quality="low"`, which drops the scrim's blur, the idle sheens, and the pulse of the marks that wait for the user (they stay lit). The server says when the built-in runtime begins to answer and when it is done, whoever asked; a pause of up to a second and a half between two requests belongs to the same work. A window that is not in use also draws at half rate.
- **While the picture is away.** While the stage's shaders are compiled, and after the browser has lost its GPU process, the flat artwork and Canvas2D stand in, and the lit picture comes back by itself. Canvases follow the zoom, up to two pixels for each of the page's.
- **What counts as slow.** Frames are held against the display's own pace, which is believed from 60 down to 45 a second. A level of quality that is lost again right after it was won back is tried ever less often, so the picture settles. While nothing is drawn a level comes back after 30 seconds, and is taken away again within a few frames if the stylesheet's own motion makes them late with it; each time that happens, the next try waits twice as long. What comes to rest is drawn once more at full resolution, and then nothing draws.
- **Too much for the machine.** Without a GPU, as in a virtual machine, the stylesheet's own motion can be too much as well, so a handful of frames is timed every 15 seconds while nothing is drawn. Where frames still take more than 50 ms at the lowest quality, everything holds still as with *Calm*, for half a minute at first and longer each time it was in vain.
- **Visual effects** (Settings, Appearance). *Auto* does all of the above. *Full* always draws everything. *Calm* keeps the light and stops the motion, for this app alone.
- **Reduced motion** stops every loop, and *Calm* does the same for this app alone. Pulses rest mid-guide, so work still looks lit. A prompt without a plan keeps its light at the start of its thread, which says nothing about how far along it is. A surface that holds still is drawn again only when what it shows, its size or the theme changes.
- **Forced colors** replaces light with lines: what is chosen, what can be pressed, what has focus, and where one surface ends. The line around a chosen control follows from its `aria-pressed`, `aria-selected` or `aria-checked`, so every choice has to carry one. Everything you read or press stands on the system's own ground, also when the app's theme is the opposite one.

## UI Dependencies

| Capability | Package |
| --- | --- |
| Popovers, dialogs, menus, tooltips | `radix-ui` |
| Command palette | `cmdk` |
| UI iconography | `@phosphor-icons/react` (re-exported via `packages/ui/src/components/ui/icons.ts`) |
| Icon transitions & overlay springs | `motion` |
| Transcript auto-scroll anchoring | `use-stick-to-bottom` |
