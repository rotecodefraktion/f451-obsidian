import { type App, Notice, PluginSettingTab, Setting } from 'obsidian'
import type F451Plugin from './main'
import type { NamedPair } from './obsidian/pair-modal'

export interface F451Settings {
  address: string
  pairs: NamedPair[]
  conflicts: 'ask' | 'vault' | 'f451'
  autoSync: boolean
  autoMinutes: number
  autoSend: boolean
}

export const DEFAULT_SETTINGS: F451Settings = {
  address: '',
  pairs: [],
  conflicts: 'ask',
  autoSync: false,
  autoMinutes: 15,
  autoSend: false,
}

export const MIN_MINUTES = 5

/** The address without a trailing slash. Throws if the token must not be sent there. */
export function checkAddress(address: string): string {
  let url: URL
  try {
    url = new URL(address.trim())
  } catch {
    throw new Error('Enter the f451 address, for example https://wiki.example.com')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new Error('Use https://. http:// is only accepted for addresses in your own network.')
  }
  return url.origin + url.pathname.replace(/\/+$/, '')
}

function isLocalHost(host: string): boolean {
  // IPv6: loopback, unique local and link-local.
  if (host.startsWith('[')) return host === '[::1]' || /^\[(f[cd][0-9a-f]{2}|fe80):/.test(host)
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
  }
  return !host.includes('.') || host.endsWith('.local') || host.endsWith('.lan')
}

export class F451SettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private plugin: F451Plugin,
  ) {
    super(app, plugin)
  }

  display(): void {
    const el = this.containerEl
    const settings = this.plugin.settings
    const save = () => this.plugin.saveSettings()
    el.empty()

    new Setting(el)
      .setName('f451 address')
      .setDesc('For example https://wiki.example.com')
      .addText((text) =>
        text.setValue(settings.address).onChange(async (value) => {
          settings.address = value.trim()
          await save()
        }),
      )

    new Setting(el)
      .setName('Token')
      .setDesc(
        'Create it in f451 under Settings → Personal access tokens with "Read and write". ' +
          "Obsidian keeps it in its secret storage on this device, not in the vault.",
      )
      .addText((text) => {
        text.inputEl.type = 'password'
        text.setValue(this.plugin.token).onChange(async (value) => {
          this.plugin.token = value.trim()
          // Restarts the automatic sync, which stops when a token is refused.
          await save()
        })
      })

    new Setting(el).setName('Test connection').addButton((button) =>
      button.setButtonText('Test').onClick(() =>
        this.attempt(async () => {
          const { displayName } = await this.plugin.createClient().me()
          new Notice(`f451: connected as ${displayName}`)
        }),
      ),
    )

    new Setting(el)
      .setName('Folders')
      .setDesc('Which folder of the vault belongs to which place in f451. You can also right-click a folder.')
      .addButton((button) =>
        button
          .setButtonText('Add folder')
          .setCta()
          .onClick(() => this.edit({})),
      )
    for (const pair of settings.pairs) {
      new Setting(el.createDiv({ cls: 'f451-pair' }))
        .setName(`${pair.folder} ↔ ${pair.label}`)
        .setDesc(pair.publish ? 'Published directly' : 'With review')
        .addExtraButton((button) =>
          button
            .setIcon('pencil')
            .setTooltip('Edit')
            .onClick(() => this.edit(pair)),
        )
        .addExtraButton((button) =>
          button
            .setIcon('trash-2')
            .setTooltip('Stop syncing this folder. Notes and pages stay.')
            .onClick(async () => {
              settings.pairs = settings.pairs.filter((other) => other !== pair)
              await save()
              this.display()
            }),
        )
    }

    new Setting(el)
      .setName('Conflicts')
      .setDesc('What to do if a page was changed on both sides')
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ ask: 'Ask me', vault: 'Keep vault version', f451: 'Take f451 version' })
          .setValue(settings.conflicts)
          .onChange(async (value) => {
            settings.conflicts = value as F451Settings['conflicts']
            await save()
          }),
      )

    new Setting(el)
      .setName('Automatic sync')
      .setDesc('Gets changes from f451 at an interval. It never asks questions.')
      .addToggle((toggle) =>
        toggle.setValue(settings.autoSync).onChange(async (value) => {
          settings.autoSync = value
          await save()
        }),
      )

    new Setting(el)
      .setName('Interval in minutes')
      .setDesc(`At least ${MIN_MINUTES}`)
      .addText((text) => {
        text.inputEl.type = 'number'
        text.setValue(String(settings.autoMinutes)).onChange(async (value) => {
          const minutes = Number(value)
          if (!Number.isInteger(minutes) || minutes < MIN_MINUTES) return
          settings.autoMinutes = minutes
          await save()
        })
      })

    new Setting(el)
      .setName('Automatic sync also sends changes')
      .setDesc('Sends to every folder pair without you starting it, with review or directly as set there.')
      .addToggle((toggle) =>
        toggle.setValue(settings.autoSend).onChange(async (value) => {
          settings.autoSend = value
          await save()
        }),
      )
  }

  private edit(pair: Partial<NamedPair>): void {
    void this.attempt(async () => this.plugin.editPair(pair, () => this.display()))
  }

  private async attempt(action: () => Promise<void>): Promise<void> {
    try {
      await action()
    } catch (error) {
      new Notice(`f451: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
