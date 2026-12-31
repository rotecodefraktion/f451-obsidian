# f451 Sync

An Obsidian plugin that syncs notes with an [f451](https://github.com/rotecodefraktion/f451)
knowledge base. You get the pages of the spaces you choose as notes. What you change arrives in
f451 as a draft with an open review; the plugin never publishes anything itself.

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
4. Press "Load spaces" and switch on the spaces you want. Nothing is chosen at first.
5. Run the command "Sync with f451" or use the ribbon icon.

Commands:

- **Sync with f451**: get and send changes.
- **Get changes from f451**: only receive.
- **Send changes to f451**: only send.
- **Open this page in f451**: opens the page of the current note in the browser.

Automatic sync is off by default. When on, it runs at the chosen interval (at least 5 minutes),
only receives unless you also allow sending, and never opens a dialog. What needs a decision waits
for your next manual sync.

## Layout in the vault

```
f451/                      sync folder
  Handbook.md              root page of the space "Handbook"
  Handbook/
    Onboarding.md          a subpage
    Onboarding/
      Laptop.md            a subpage of "Onboarding"
    _media/<page id>/      images of a page
```

A note keeps the frontmatter from f451 unchanged; its `id` identifies the page. Links between
pages and to images are translated to links that work in Obsidian, and back when you send.

A new note without `id` below a space folder becomes a new page under the page its folder belongs
to. If there is no such page, it is reported. A note directly in the space folder goes under the
root page, or to the top level if the space has none.

## How a change becomes a review

Edit a note and sync. The plugin creates a draft of the page in f451 and opens a review. Further
changes update that draft while the review is open. Once the review is approved, the next sync gets
the published version. A page that already has a draft the plugin did not make is left alone and
reported.

## Conflicts

A conflict arises when a page was changed on both sides, when the plugin's draft was edited in
f451, or when its review was discarded. By default you are asked, with both texts side by side:
keep the vault version, take the f451 version, or decide later. You can also set the plugin to
always keep one side.

## Deletions

The plugin always asks, in both directions. If a note is gone from the vault, you can delete the
page in f451 (this opens a deletion review), restore the note, or keep the page and stop syncing
it. If a page is gone from f451, you can delete the note or keep it.

## Limits

- Images: png, jpg, gif, webp and svg.
- Moving or renaming a note stays local; the page in f451 is not moved. A page renamed in f451
  renames the note, unless you have moved it.
- When a page renamed in f451 renames its note, the plugin repairs the links in the synced notes.
  Links in your other notes are only updated if "Automatically update internal links" is on in
  Obsidian under Settings → Files and links.
- Restricted pages are skipped.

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
