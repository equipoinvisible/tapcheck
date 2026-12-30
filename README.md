# tapcheck

**English** · [Español](README.es.md)

**Your app works on your phone. Does it work on the other six?**

tapcheck opens your web app in a hidden Chrome at 7 phone sizes, in light and dark mode, taps through it like an impatient person, and hands you a report with photos.

![tapcheck finding bugs on 7 phones](docs/tapcheck.gif)

It finds what unit tests never see:

| Issue | Example |
|---|---|
| **Covered** | A sticky bar sits on top of your Save button |
| **Clipped** | Text cut in half with no ellipsis |
| **Overflow** | The page scrolls sideways on a 360 px phone |
| **Too small** | A 24 px tap target |
| **Contrast** | Grey on cream, unreadable outdoors |
| **Errors** | A tap that throws in the console |
| **Dead taps** | A button that does nothing at all |

## Try it

You need Node 22+ and Chrome. There is nothing to install and there are no dependencies: it is one file.

```bash
git clone https://github.com/equipoinvisible/tapcheck && cd tapcheck
npm run demo          # a small shop with one bug of each kind
open report/report.html
```

On your own app:

```bash
node tapcheck.mjs --site ./dist --out ./report
node tapcheck.mjs --site http://127.0.0.1:5173 --out ./report --routes /,/settings --phones quick
```

| Option | What it does |
|---|---|
| `--site` | A folder with your build, or a local URL |
| `--out` | Where the report goes (`report.html`, `report.json` and photos) |
| `--phones` | `quick` (3 sizes) or `all` (7) |
| `--steps` | Taps per phone. Default 60 |
| `--routes` | Screens to start from, comma separated |
| `--setup` | A `.js` file that runs in the page first: log in with a demo user, skip onboarding |
| `--seed` | Same seed, same taps. Useful to repeat a bug |

## Made for coding agents

Agents write UI faster than anyone can check it. Put this in your `AGENTS.md` or `CLAUDE.md`:

```md
Before you say a UI change is done, run
`node tapcheck.mjs --site <build> --out <tmp> --phones quick`
and read report.json. Fix errors, covered, clipped and overflow. If it reports 0 taps, the run does not count.
```

## Safe by default

- Only runs against a folder or `127.0.0.1`. It refuses any other address.
- Blocks external requests while it taps, so a test never writes to your real backend. Google Fonts and jsDelivr are allowed.
- Chrome stays hidden and uses a throwaway profile.

## What it does not do

It is Chrome at phone sizes, not a real iPhone: it does not test Safari, the camera or GPS. Apps that keep old screens mounted underneath can give false "covered" reports, so look at the photo.

The code comments are in Spanish. The keys in `report.json` too: `tapado` covered, `cortado` clipped, `se_sale` overflow, `chico` too small, `contraste` contrast, `dudoso` dead tap.

## License

MIT
