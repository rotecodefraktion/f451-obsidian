# f451 Sync

An Obsidian plugin that syncs folders of your vault with an
[f451](https://github.com/rotecodefraktion/f451) knowledge base. You choose which folder belongs to
which place in f451. Your notes stay where they are; what you change arrives in f451 with a review
or, if you want that for a folder, is published directly.

Needs f451 1.6 or later and Obsidian 1.11.4 or later.

## Installation

The plugin is not in Obsidian's plugin directory yet. The easiest way is
[BRAT](https://github.com/TfTHacker/obsidian42-brat), a community plugin that installs plugins from
GitHub and can keep them up to date:

1. In Obsidian, open Settings → Community plugins, then install and enable "BRAT".
2. In the settings of BRAT, press "Add beta plugin" and enter `rotecodefraktion/f451-obsidian`.
3. Choose the latest version and confirm. "f451 Sync" is now among your community plugins.

Without BRAT:

1. Download `main.js`, `manifest.json` and `styles.css` from the latest GitHub release.
2. Put them into `<vault>/.obsidian/plugins/f451-sync/`.
3. In Obsidian, open Settings → Community plugins and enable "f451 Sync".

## Setup

1. In f451, open Settings → Personal access tokens and create a token with "Read and write".
2. In Obsidian, open the settings of "f451 Sync" and enter the f451 address and the token.
   `http://` is only accepted for addresses in your own network (loopback, private addresses,
   `.local`, `.lan`, names without a dot).
3. Press "Test connection".
4. Right-click a folder in the file list and choose "Sync with f451…", or press "Add folder" in the
   settings. Choose the space, the place in it and what happens to your changes.
5. Press "Save and sync". Before anything is created in f451 you see the list of the new pages.

Later you sync with the command "Sync with f451" or the ribbon icon.

Commands:

- **Sync with f451**: get and send changes.
- **Get changes from f451**: only receive.
- **Send changes to f451**: only send.
- **Open this page in f451**: opens the page of the current note in the browser.

Automatic sync is off by default. When on, it runs at the chosen interval (at least 5 minutes),
only receives unless you also allow sending, and never opens a dialog. What needs a decision waits
for your next manual sync.

## Folder pairs

Each pair connects a folder with a place in f451:

- **Page named like the folder**: the notes become subpages of a page at the top of the space. It is
  created if there is none.
- **Below an existing page**: the notes become subpages of the page you choose.
- **Whole space**: all pages of the space, at its top level or below its start page.

The page a pair points to is not synced itself, only what is below it. You can have several pairs,
also in one space, but they must not overlap.

```
Knowledge/Clippings/            f451: Notes / Clippings
  Zsh setup.md                    Zsh setup
  AI course/                      AI course           (created for the folder)
    Basics.md                       Basics
```

In f451 every folder is a page, so the plugin creates one for each subfolder. It gets a note in the
vault (`AI course.md` next to the folder) only once somebody writes to it in f451. A page with
subpages from f451 becomes a note plus a folder of the same name. Images of pages from f451 are in
`_media/<page id>/` in the synced folder.

A new note becomes a page with its `title` property or else its file name as title, and gets the
properties `id` and `title`; the `id` identifies the page. The other properties and the text stay as
you have written them. Links between synced notes and to images are translated for f451, and back
when a page comes from there.

The plugin asks before a pair creates its first pages and before it creates more than 10 at once.

## What happens to a change

- **With review**: the plugin creates a draft of the page in f451 and opens a review. Further
  changes update that draft while the review is open. Every page has a review of its own.
- **Publish directly**: the plugin also approves the review with your account, so the page is
  published at once. The history in Git stays complete. If f451 does not let you publish, the review
  stays open and the next sync tries again.

A page that already has a draft the plugin did not make is left alone and reported.

## Conflicts

A conflict arises when a page was changed on both sides, when the plugin's draft was edited in
f451, or when its review was discarded. By default you are asked, with both texts side by side:
keep the vault version, take the f451 version, or decide later. You can also set the plugin to
always keep one side.

## Deletions

The plugin always asks, in both directions. If a note is gone from the vault, you can delete the
page in f451 (with a deletion review, or at once if the folder publishes directly), restore the
note, or keep the page and stop syncing it. If a page is gone from f451, you can delete the note or
keep it.

## Limits

- Images: png, jpg, gif, webp and svg.
- Moving or renaming a note stays local; the page in f451 is not moved. A page renamed in f451
  renames the note, unless you have moved it.
- When a page renamed in f451 renames its note, the plugin repairs the links in the synced notes.
  Links in your other notes are only updated if "Automatically update internal links" is on in
  Obsidian under Settings → Files and links.
- Restricted pages are skipped.
- The vault as a whole cannot be a folder of a pair.
- A note moved out of its synced folder counts as deleted there.

## What is stored where

In `<vault>/.obsidian/plugins/f451-sync/`:

- `data.json`: your settings, without the token.
- `state.json`: which pages were synced in which version. If it is lost, pages are matched by
  their `id` again and differing texts become conflicts.

The token is in Obsidian's secret storage under the name `f451-sync-token`, outside the vault. It is
not copied, shared or synced with the vault, so every device needs it entered once. On the desktop
Obsidian encrypts it with the keychain of the system, if there is one. Other plugins of the vault
can read that storage. If you no longer need the token, revoke it in f451.

The plugin talks only to the f451 address you enter.

## Build

```
npm ci
npm run typecheck
npm test
npm run build
```

## License

Apache-2.0, see `LICENSE` and `NOTICE`.
