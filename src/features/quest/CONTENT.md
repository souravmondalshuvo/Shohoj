# Writing content for Shohoj Quest

Zones and quests are data. Adding one never means touching the engine: you edit
a file under `content/`, run the tests, and it is in the game.

The schema is `content/schema.ts`. It is strict, so a misspelt key or a test
that does not match its method fails `npm run test:unit` with the path to the
problem. The six quests in `content/zones/bridge.ts` are worked examples, one of
each kind. Copy the nearest one.

## Add a quest

1. Open the zone's file, for example `content/zones/bridge.ts`.
2. Add an object to `quests`. Where you put it is the order students meet it,
   and a quest can only list quests above it in `requires`.
3. Add its reference solution to the zone's `*.solutions.ts` file under the
   same id. The app never imports that file; the tests do.
4. Run `npm run test:one quest`.

Every quest has these fields:

| Field | What it is |
| --- | --- |
| `id` | Lowercase words with hyphens, unique in the whole world. Progress is saved under it, so never rename a published quest. |
| `type` | `predict`, `hero`, `fill`, `fix` or `write`. |
| `title` | Up to 60 characters. |
| `story` | What the quest-giver says, one speech bubble per entry. |
| `task` | The instruction above the editor. |
| `concepts` | Syllabus topics, shown in the quest log. |
| `xp` | Reward. A student's total is recounted from these, so changing one changes everyone's total. |
| `hints` | Optional. Revealed one at a time. |
| `requires` | Optional. Ids of quests that must be done first. |
| `boss` | Optional. `true` on the one quest that opens the zone's exit. |

Then, by type:

**`predict`** — the student types what a snippet prints. No Java runs, so make
it the first quest of a zone: nothing large is downloaded until a code quest
opens.

- `snippet`: the code, shown read-only.
- `answer`: exactly what it prints.
- `explanation`: shown after a correct answer.

**`write`** and **`fix`** — the student edits a whole file. `starter` is what
the editor opens with: a skeleton for `write`, a program with a bug for `fix`.
A `fix` starter should compile; the bug is in what it does.

**`fill`** — `template` is a program with one line that is only `__BLANK__`.
The student types that line. Their answer is placed at the indentation of the
line above.

These three are graded by `grading`, in one of two modes:

```ts
// A full program. The class must be Main. Run once per test.
grading: {
  mode: 'stdio',
  tests: [
    { name: 'Five planks', stdin: '5\n', expected: '15\n' },
    { hidden: true, stdin: '0\n', expected: '0\n', hint: 'What if there are no planks?' },
  ],
}

// One method, called with each test's arguments. The class is Solution
// unless you set className.
grading: {
  mode: 'method',
  method: { name: 'digitSum', params: [{ type: 'int', name: 'n' }], returns: 'int' },
  tests: [
    { args: [1234], expected: 10 },
    { hidden: true, args: [0], expected: 0 },
  ],
}
```

- Output is compared line by line. Spaces at the end of a line and blank lines
  at the end are ignored; everything else counts, including the spaces at the
  start of a pattern's rows.
- A hidden test shows the student that it failed and its `hint`, and nothing
  about its data. Write the hint for the mistake that test exists to catch.
- At least one test must be visible.
- Method types: `int`, `long`, `double`, `boolean`, `char`, `String`, and arrays
  of each. A `double` result is compared with a small tolerance. A `void`
  method is tested with `expectedStdout` instead of `expected`.
- `timeLimitMs` is per test and defaults to 3000. A test that runs longer is
  killed and reported as a probable infinite loop.

**`hero`** — the student's code drives a hero across a board.

```ts
level: {
  grid: ['#########', 'S.*..*.*G', '#########'],
  facing: 'E',
},
goal: { reach: true, collectAll: true },
```

`S` start, `G` goal, `.` walkable, `*` an item, `#` impassable. Rows must be the
same length. The starter declares `Hero hero = new Hero();` and the student can
call:

| Call | Does |
| --- | --- |
| `hero.step()` | Walks one square forward. Walking into `#` ends the run. |
| `hero.turnLeft()`, `hero.turnRight()` | Turns on the spot. |
| `hero.pick()` | Picks up the item on this square. |
| `hero.frontIsClear()` | `true` if the next square can be walked on. |
| `hero.onItem()` | `true` if there is an item here still to pick. |
| `hero.atGoal()` | `true` on `G`. |

`maxActions` (default 200) is how many actions the hero takes before stopping,
tired.

### Source rules

`rules` are checked on the student's text before anything runs. They are how a
loop quest refuses ten pasted lines:

```ts
rules: [
  { kind: 'atMost', token: 'hero.step(', max: 1, message: 'Write hero.step() only once.' },
  { kind: 'requires', anyOf: ['while', 'for'], message: 'This needs a loop.' },
]
```

Comments and strings do not count. The tests check that a starter does not
already pass its own rules.

## Add a zone

1. Create `content/zones/<id>.ts` exporting a `ZoneInput`, and
   `content/zones/<id>.solutions.ts`.
2. In `content/world.ts`, import it and put it in place of that zone's locked
   stub.
3. Set `status: 'open'`, and give it a `map` key and a `giver`.
4. Open with a `predict` quest, and mark one quest `boss: true`.
5. Draw its map (below), save it as `assets/maps/<map>.json`, and add one line
   for it to `assets/maps/index.ts`.

A locked zone needs only `id`, `order`, `name`, `tagline`, `topics` and
`status: 'locked'`. It is listed in the quest log and cannot be entered.

The game opens the first zone whose status is `open`. Walking from one zone to
the next is not built yet: with two open zones, the second is unreachable.

## Draw a zone's map

A map is drawn in [Tiled](https://www.mapeditor.org/) and exported as JSON. The
game reads meaning from layer names and marker names, so a map needs no code.

Set the map up like this:

- Orthogonal, 16 by 16 pixel tiles, not infinite.
- One tileset: `assets/roguelikeSheet_transparent.png`, tile size 16, margin 0,
  spacing 1. Press **Embed in Map** on the Tilesets panel, or the export will
  not carry it.
- Tile Layer Format: CSV. Export as JSON, uncompressed.

Tile layers are drawn in the order they are listed. Their names say what they
are for; only the start of the name matters, so `built` and `built rails` are
both built layers.

| Layer name starts with | What it does |
| --- | --- |
| `blocked` | Never drawn. Any tile on it marks a square nobody can walk on. Use any tile. |
| `built` | Hidden inside a gate that is shut, drawn once it opens: what a quest builds. Put what is there before the work (a bridge's piles, a foundation) on an ordinary layer, so the student sees what the quest is for. |
| `barrier` | Drawn only inside a gate that is shut: what a quest removes. |
| `above` | Drawn over the characters: treetops, a lintel. |
| anything else | Always drawn, under the characters. |

Add one object layer named `markers`:

| Marker name | Shape | What it is |
| --- | --- | --- |
| `spawn` | point | Where a new player starts. |
| `giver` | point | Where the quest-giver stands. Nobody walks through that square. |
| `exit` | rectangle | Stepping in finishes the zone. |
| `gate` | rectangle | Squares that are shut until a quest is solved. Give it a custom property `quest` (string) holding the quest's id. |

A gate is how solving a quest changes the place. Its squares cannot be walked
on until its quest is solved, and walking up to one opens that quest. A quest
can have several gates, and a quest with no gate is still offered by the
quest-giver and the quest log. The boss quest needs a gate between the player
and the exit.

Draw the map as it looks when everything is solved, then lay the gates over
the parts that have to be earned.

An optional object layer named `scenery` brings the place to life. Nothing on
it changes the rules, except that nobody walks through a person:

| Object | What it is |
| --- | --- |
| `figure` (point) | A person standing about. Give it a custom property `look` (string) naming one of `LOOKS` in `assets/looks.ts`: `seller`, `fisher`, `farmer`, `villager`. They breathe gently, and block their square. |
| a tile object | Any tile from the sheet, placed with **Insert Tile**. Name it `float` and it bobs on the water: a boat at its mooring. |

Movement stops for a student whose system asks for reduced motion.

`npm run test:one questWorld` reads every open zone's map and fails, saying
why, if a gate names a quest that does not exist, if a new player cannot reach
the quest-giver, if the exit cannot be reached with every quest solved, or if
it can be reached without the boss.

The Bridge's map is drawn by `scripts/quest_bridge_map.mjs` instead of by
hand, so that its spans line up with its quest ids. Re-run the script after
changing it; the tests fail if the committed map is stale. Opening
`assets/maps/bridge.json` in Tiled shows how the layers and markers fit
together.

Art is Kenney's "Roguelike/RPG Pack" and "Roguelike Characters", both CC0.
People are built from the characters sheet in layers (body, trousers, shoes,
shirt, hair, hat), so a new person is a new entry in `LOOKS` in
`assets/looks.ts`; the hero and the quest-giver (`hero`, `boatman`) are there
too. What the hero board is drawn with is in `assets/sprites.ts`.

The Bridge is a river village in Bengal, late in the afternoon: a ghat and
jetty, a market by the road, paddy on both banks, kash and reeds along the
water. Give a new zone a place of its own in the same spirit rather than an
empty field: dense edges, people at work, something moving.

## The 3D zone

On the main site the zone is drawn in 3D by `game/zoneGame3d.ts`. The 2D
tiles are the fallback (`game/rendererChoice.ts` decides):

- a browser that cannot start WebGL 2, or whose WebGL runs in software with
  no graphics card behind it (3D there is a few frames a second), gets 2D;
- `?quest3d=0` in the address asks for 2D, `?quest3d=1` for 3D even on a
  software renderer (on the main site: `…/Shohoj/?quest3d=0#calculator/quest`);
- a 3D zone that still fails to start falls back to 2D.

Only the main site offers 3D (`quest/embed.tsx` hands the 3D module to the
screen); the shell's `/quest` stays 2D, so its bundle does not carry it. So
every zone must be playable in both: the same Tiled map drives both.

It has two quality levels (`game/effects3d.ts`). "high" adds soft ambient
shading, a little bloom, a miniature-style blur at the top and bottom of the
view and a colour grade; "low" draws the scene directly. A touch screen, or a
software renderer that names itself, starts on "low"; a device that keeps its
renderer's name to itself starts on "high". Any device whose frames run slow
on "high" for about three seconds is moved to "low", with less grass and a
smaller shadow map. `&quest3dq=high` or
`&quest3dq=low` in the address forces one, to compare.

Loading is ordered for a phone. The people's models are requested as the
zone starts to be built; the scene's shaders, and then the people's, are
compiled in the background (`compileAsync`) before they are first drawn, so
neither the first frame nor the people stepping in holds the page still.
Each step is marked on the page's performance timeline as `quest3d:<step>`
(`start`, `built`, `compiled`, `ready`, `first-frame`, `people-arrived`,
`people-swapped`, `people-frame`, …): read them with
`performance.getEntriesByType('mark')` to see where a device spends its time.
On an iPhone 14 Plus before this ordering, the zone appeared after about 5 s,
the people 4 s later, and their first frame froze the page for 2.8 s.

A shader compiled ahead only helps if it is the one the frame asks for, and
three.js keys shaders by more than the material (`Finish.compile` in
`game/effects3d.ts` lists what). Measure a change on a first visit, never a
second: browsers keep compiled shaders between visits, on macOS even across
fresh profiles, so a repeat run hides the problem. On the main site, a first
visit on a laptop froze for 2.1 s on "high" and 1.0 s on "low" while the shadow
type and the composer's buffer were keyed wrong. Once compiled as drawn, both
first frames take about 0.1 s.

The sky's light (`skyLight`) is made first, then everything is compiled for a
scene that has it: a lit material's shader is keyed by whether there is one,
so the people wait for it too, even when their models arrive sooner. Its own
four shaders (the sky and the PMREM generator's three passes) compile in the
background like the rest. Built in the zone's constructor instead, they held
the page still for about 0.4 s before anything showed; now no step of the
load holds it for more than about 0.17 s on "high" and 0.09 s on "low".

Two shaders were still built on a frame after that, and only a phone showed
it: the sun's shadow pass draws every mesh that casts a shadow again, in
three's depth material, and `compile()` never sees that pass. On an iPhone's
first visit the shadow shader of the animated people stopped the frame they
appear in for 1.4 s, and the scene's stopped the first frame for 0.4 s.
`Finish.compileShadows` now compiles them with the rest, keyed as the pass
asks (its side turned over, no fog: the pass draws with no scene of its own).
To find a shader built on a frame, record `shaderSource` calls between the
`quest3d:` marks; a shader built twice with the same source differs only in
its key, which `WebGLPrograms.getProgramCacheKey` lists.

What remains is building the place, which the zone's constructor does in one
go, so the page can neither draw nor take a tap until it ends. On an iPhone it
was the longest pause of the load, about 0.75 s, most of it the ground. Keep
that build lean: the ground's field makes no object per point it is asked
about (`ground3d.ts`), a model built of repeated shapes takes them from
`kit.shape`, which makes each shape and size once (a grove of trees is a few
blobs and trunks, not a few per tree), and the sky's light starts in a task of
its own. That cut the build by about a third at a phone's speed: in Chrome
slowed four times, the longest pause fell from about 0.21 s to 0.15 s. Never
reshape a geometry from `kit.shape`, it is shared; make a bent one (the boat's
hull) with `new`. `tests/questGround.test.js` holds the drawn ground to
`heightAt`, which everything standing on it asks.

The people are rigged, animated models (`game/people3d.ts`): Quaternius's
CC0 Universal Base Characters, moved by his CC0 Universal Animation Library,
built into `assets/people/{man,woman}.glb.gz` by
`npm run build:quest-people` (`scripts/build_quest_people.sh`, which needs
Blender and the two packs unzipped; their licence is beside the files). The
files have no textures: each body vertex knows which part of the body it is,
and the zone colours the parts from an outfit in `OUTFITS` in
`zoneGame3d.ts` (a shirt is torso and upper arms; a lungi rolled to the knee
is hips and thighs). A new person in the 3D zone is a new outfit there, as
well as a `LOOKS` entry for 2D. A skirt (lungi, sari) hangs from the hips and
barely follows the legs, so give it only to people who stand; a runner, a
sitter or a kneeler wears trousers or a rolled lungi. They play an idle,
talking, sitting or kneeling loop, and the hero jogs at the pace he moves.
The models arrive after the zone opens (about 0.6 MB, once); until then, and
for good if they cannot be loaded, everyone is drawn from simple shapes. The
canvas says which: `data-quest-people` is `loading`, `models` or `shapes`.

It builds the place from the same map. `world/sceneKinds.ts` names each tile
(a tree, a hut's door, a pile in the river, a span of deck), and the 3D
version models that thing in its place. So a map works in both, with one
condition: every tile it uses must be one `sceneKinds.ts` can name.
`npm run test:one questScene` fails, listing the tile, if one is not. Name it
there, and give it a model in `zoneGame3d.ts`.

## Check your work

```bash
npm run test:one quest
```

Validates every zone, checks each quest has a reference solution that gets past
its rules, and runs the grader's and engine's own tests. No Java runs.

```bash
npm run quest:check
```

Runs every reference solution through the real Java engine in a headless
browser, and checks that no code quest is already solved by its starter. It
downloads about 14 MB from CheerpJ's CDN, so it is not part of CI: run it after
writing or changing quests. Add a word to check only matching quests, for
example `npm run quest:check -- bridge-the-toll`.

When you add a zone's solutions file, spread it into `content/solutions.ts`.

```bash
npm run test:e2e:quest-real
```

Plays through real quests in the real page with the real Java engine: an
endless loop is killed and the game carries on, a compiler error lands on its
line, a reference solution passes. Also about 14 MB from CheerpJ's CDN and also
not part of CI. Run it after changing anything under `runner/`, the harness,
or `worker/questSandbox.js`, which is the page the engine runs in.

The browser tests that are part of CI (`e2e-shell/quest-*.spec.js`) never run
Java. They put a stand-in where the engine goes and script its answers; the
helper for writing one is `e2e-support/questRunner.js`. A new quest type, or a
new kind of verdict, wants a test there.

## What is saved

A student's save is the ids of the quests they solved, when, and where their
hero stood. It is kept on their device and, when signed in, in Firestore at
`questProgress/{uid}`. XP is not saved: it is recounted from the content every
time.

For an author that means:

- Never rename a published quest's `id`. The save is keyed by it, so a renamed
  quest reads as unsolved for everyone who solved it.
- Never reuse a retired quest's `id` for a different quest. It would arrive
  already solved.
- Changing a quest's `xp`, its `requires` or its place in the list is safe.
- Deleting a quest is safe. Its id stays in old saves and is ignored.

Grading happens in the student's browser. Treat progress as self-study data:
do not attach anything of value to it.
