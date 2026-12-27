<img src="extension/icons/128.png" width="72" alt="Eudler's logo: two white triangles forming a lightning bolt">

# Eudler

**Say what you need and the right page opens.** An open-source, Chrome-only alternative to OpenAI's Skydive and to Freefall.

Those two control your whole computer. Eudler does one narrower job: it gets you back to pages you've already been to. Hold a key, describe the page the way you remember it, and it opens.

- **"Open the bread page"** opens the sourdough article you read last week.
- **"That page about a city in Japan"** fits three pages, so it shows all three and you pick.
- **"Reply to Sam: yes, count me in"** types the reply on the page in front of you, then waits for your OK before it presses Send.

![Three choices shown by Eudler: Kyoto, Osaka and Nara](docs/options.png)

## How it compares

| | Eudler | [Skydive](https://openai.com/index/meet-skydive/) | [Freefall](https://github.com/walidboulanouar/freefall) |
|---|---|---|---|
| Works in | Chrome | The whole desktop | The whole desktop |
| Finds pages from your history | Yes, that's its main job | Not mentioned in its docs | Not mentioned in its docs |
| How it sees | Reads page text. No screenshots | Live video of your desktop | Pictures of your screen as it changes |
| Where that goes | Anthropic | OpenAI | The AI provider you choose, or a model on your own computer |
| Asks before sending a message | Yes | Yes | Yes |
| Systems | Chrome 120+. Tested on Linux only so far | macOS 26+, Windows | macOS 14+ on Apple silicon. Windows and Linux in preview |
| Price | Free, plus your own Anthropic API use | Included in some paid ChatGPT plans | Free, plus your model use |

Checked on 27 December 2026 against each project's own pages. All of this changes fast, so tell us if a line is out of date.

**Pick one of the others** if you want to control apps outside the browser, or if nothing may leave your computer (Freefall can run on a local model).

## What leaves your computer

- **Stays with you:** your voice, what Eudler remembers, and your API key. Speech is turned into text on your own computer.
- **Goes to Anthropic, with your key:** your requests, titles and links that might match, and the text of pages Eudler reads. That can include email and documents.
- **Goes to us:** nothing. There is no Eudler server and no tracking.

It reads pages you use often in the background. You can turn that off, list sites it must never open to read, and delete everything with one button.

Your key is stored unencrypted in Chrome's extension storage. Websites can't read it, but a virus on your computer could. Make a key just for Eudler, with a low monthly limit.

## Install

It isn't in the Chrome Web Store yet. To build it you need Node 22 or newer and `zip`:

```sh
cd app
npm install
npm run build
```

Then open `chrome://extensions`, turn on Developer mode, press "Load unpacked" and choose the `build/eudler` folder. The setup page opens and asks for an [Anthropic API key](https://platform.claude.com).

To type a request, click Eudler's button in the toolbar. The same menu has the settings and a full reset.

Speech needs a 660 MB download and finding pages by meaning needs 137 MB, both once, from Hugging Face. You can skip speech and type instead.

**Cost:** we estimate about $11 a month at 20 requests a day. Replies and forms cost extra. It stops at $1 a day unless you change that.

## How well it works

In our test of 18 requests, run three times each, 48 of 54 picks were right and none opened a wrong page. That was one person's browsing, so yours will differ. It hasn't been tested on Windows or a Mac yet.

## Where things are

| Folder | What's in it |
|---|---|
| `extension/` | The Chrome extension: the bar, the settings, and the hidden reader |
| `extension/brain/` | What runs the AI inside the extension: storage, speech, spending limits |
| `app/agent/` | Understanding a request, picking a page, reading pages, acting on them |
| `app/browser/` | Reading and controlling a page |
| `app/tools/` | The build scripts |

Some code and comments mention a local model (Ollama) or an Electron app. Eudler grew out of those, and the extension doesn't use them.

Found something it gets wrong? Open an issue with what you said and what it did. Leave out anything private.

## Licence

MIT. The packages and models it uses have their own licences: see [THIRD-PARTY.md](THIRD-PARTY.md).

Not affiliated with Anthropic, Google, OpenAI or Freefall. Article text in the pictures is from Wikipedia, CC BY-SA 4.0.
