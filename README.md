<img src="extension/icons/128.png" width="72" alt="Eudler's logo: two white triangles forming a lightning bolt">

# Eudler

### The open-source alternative to OpenAI's Skydive that never watches your screen.

**[eudler.com](https://eudler.com)** · [Watch the full demo](https://eudler.com/#demo) · [Install](#install) · [Privacy](#what-leaves-your-computer)

Hold a key, say what you need, and it happens in the Chrome you already use. No live video of your desktop. No ChatGPT plan. No Eudler server in the middle.

[![Eudler answering a question about an email, opening a spreadsheet by voice, then writing a reply and sending it after an OK](docs/demo.gif)](https://eudler.com/#demo)

<sub>Clips from the [full demo, with sound](https://eudler.com/#demo). Edited, with private details blurred. Filmed on an earlier version called Board.</sub>

## What you can say

- **"Open the bread page"** opens the sourdough article you read last week. It remembers where you've been, so you never dig through history or tabs.
- **"When am I meeting Sam?"** answers from the email, without you opening it.
- **"Reply to Sam: yes, count me in"** types the reply on the page in front of you, then waits for your OK before it presses Send.
- **"That page about a city in Japan"** fits three pages, so it shows all three and you pick.

![Three choices shown by Eudler: Kyoto, Osaka and Nara](docs/options.png)

## Why Eudler instead of Skydive

- **It doesn't watch you.** Skydive works from live video of your desktop. Eudler reads page text and takes no screenshots.
- **It knows your web.** Finding pages again from your own history is its main job.
- **Your voice stays home.** Speech becomes text on your own computer.
- **No subscription.** Eudler is free. You pay Anthropic for what you use, and it stops at $1 a day unless you change that.
- **You can check all of it.** Every line is here, under the MIT licence.

| | Eudler | [Skydive](https://openai.com/index/meet-skydive/) | [Freefall](https://github.com/walidboulanouar/freefall) |
|---|---|---|---|
| Open source | **Yes, MIT** | No | Yes |
| How it sees | **Page text. No screenshots** | Live video of your desktop | Pictures of your screen as it changes |
| Finds pages from your history | **Yes, its main job** | Not mentioned in its docs | Not mentioned in its docs |
| Price | **Free, plus your own Anthropic API use** | Included in some paid ChatGPT plans | Free, plus your model use |
| Where your data goes | Anthropic, with your own key | OpenAI | The AI provider you choose, or a model on your own computer |
| Asks before sending a message | Yes | Yes | Yes |
| Works in | Chrome | The whole desktop | The whole desktop |
| Systems | Chrome 120+. Tested on Linux only so far | macOS 26+, Windows | macOS 14+ on Apple silicon. Windows and Linux in preview |

Checked on 27 December 2026 against each project's own pages. All of this changes fast, so tell us if a line is out of date.

**Need to control apps outside the browser?** Eudler only works in Chrome, so pick one of the others for that. If nothing may leave your computer, Freefall can run on a local model.

## What leaves your computer

- **Stays with you:** your voice, what Eudler remembers, and your API key. Speech is turned into text on your own computer.
- **Goes to Anthropic, with your key:** your requests, titles and links that might match, and the text of pages Eudler reads. That can include email and documents.
- **Goes to us:** nothing. There is no Eudler server and no tracking.

It reads pages you use often in the background. You can turn that off, list sites it must never open to read, and delete everything with one button.

Your key is stored unencrypted in Chrome's extension storage. Websites can't read it, but a virus on your computer could. Make a key just for Eudler, with a low monthly limit.

## Install

It's waiting for review in the Chrome Web Store. Until then, build it yourself. You need Node 22 or newer and `zip`:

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

In our test of 18 requests, run three times each, 48 of 54 picks were right. That was one person's browsing, so yours will differ. It hasn't been tested on Windows or a Mac yet.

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
