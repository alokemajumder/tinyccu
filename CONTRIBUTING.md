# Contributing to Tiny CCU

Thanks for helping. Tiny CCU is a small, non-commercial project; every fix, from a misspelt bay number to a new feature, makes it better for everyone watching.

## Ways to help

- **Map corrections.** Wrong taxiway, missing building, outdated apron? The map comes from OpenStreetMap, so the best fix is in [OpenStreetMap](https://www.openstreetmap.org/#map=15/22.6539/88.4467) itself; it reaches Tiny CCU the next time the data is rebuilt. If you are not sure, open a [data correction](https://github.com/alokemajumder/tinyccu/issues/new?template=data_correction.yml) issue.
- **Bugs.** Open a [bug report](https://github.com/alokemajumder/tinyccu/issues/new?template=bug_report.yml) with your browser and device, and a screenshot if it is visual.
- **Ideas.** Open a [feature request](https://github.com/alokemajumder/tinyccu/issues/new?template=feature_request.yml) and describe what you would like to see. For anything large, please discuss it in an issue before writing the code.
- **Live data.** If you run an ADS-B receiver near the airport, feeding a community network such as adsb.lol makes aircraft on the ground at CCU visible to everyone.

## Development setup

```bash
npm install
npm run types   # Cloudflare type definitions (generated, not committed)
npm run dev     # http://localhost:8787
```

There is no front-end build step: edit `public/app.js`, `public/style.css` or `public/index.html` and reload. The Worker in `src/worker.ts` reloads automatically under `wrangler dev`.

Useful while working: `?hour=21` previews night, `?wx=fog` previews fog, `?style=retro` switches style.

### Things worth knowing

- **The replay.** The map shows traffic two minutes behind real life (`REPLAY_MS` in `public/app.js`). The Worker keeps three minutes of positions per aircraft (`HISTORY_MS` in `src/worker.ts`). When you start `npm run dev` there is no history yet, so the page starts a few seconds behind and eases back to two minutes over about ten minutes. That is expected.
- **Show the replayed moment, not the latest data.** Anything that describes an aircraft (lists, counts, the card, the ticker) should use `shownInfo(track)`, not `track.info`, so it matches what the map shows.
- **Two styles.** The realistic style is the default; the retro style lives in `public/retro.css` and loads with `?style=retro`. Check both when you change the interface.

## Before you open a pull request

```bash
npm run check   # TypeScript check of the Worker + syntax check of app.js
```

- Keep pull requests focused: one fix or feature each.
- Test on a phone-sized window as well as desktop.
- Watch performance. The map should stay smooth while panning and zooming; avoid work that runs every frame when it could be cached, and avoid anything that blocks a frame for more than a few milliseconds.
- Match the existing style: tabs, double quotes, small named functions, and comments that explain *why*.
- Do not commit secrets, `.dev.vars` or generated files (`worker-configuration.d.ts`, `.wrangler/`).

## Data sources and licences

Tiny CCU combines data with different licences (see [DATA-LICENSES.md](DATA-LICENSES.md)). If you add a source:

- Check that its terms allow use in a public, non-commercial project, and note them in `DATA-LICENSES.md`.
- Credit it on the site's Sources page (`public/index.html`).
- Keep API keys in Worker secrets, never in code, and respect the provider's rate limits: add it to `SOURCES` in `src/worker.ts` with a sensible `minIntervalMs`.
- Cache what you can at the edge, as `/api/photo` does, so each visitor does not cause a request to the provider.
- Aircraft photos come from Planespotters.net and must always show the photographer's name and link to the photo page.

Please do not copy code from projects under incompatible licences (for example GPL code into this MIT codebase). Ideas and public data sources are fine; code is not.

## Licence

By contributing, you agree that your contributions are released under the project's [MIT licence](LICENSE).

## Code of conduct

Everyone taking part is expected to follow the [code of conduct](CODE_OF_CONDUCT.md).
