import { type App, normalizePath, Notice, PluginSettingTab, Setting } from 'obsidian'
import type F451Plugin from './main'

export interface F451Settings {
  address: string
  syncFolder: string
  spaceIds: string[]
  conflicts: 'ask' | 'vault' | 'f451'
  autoSync: boolean
  autoMinutes: number
  autoSend: boolean
}

export const DEFAULT_SETTINGS: F451Settings = {
  address: '',
  syncFolder: 'f451',
  spaceIds: [],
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
  private spaces: { id: string; name: string; canWrite: boolean }[] | null = null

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
          this.spaces = null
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
          this.spaces = null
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
      .setName('Sync folder')
      .setDesc('Folder in the vault for the pages from f451')
      .addText((text) =>
        text.setValue(settings.syncFolder).onChange(async (value) => {
          const folder = normalizePath(value.trim())
          settings.syncFolder =
            folder === '/' || folder === '' ? DEFAULT_SETTINGS.syncFolder : folder
          await save()
        }),
      )

    new Setting(el)
      .setName('Spaces')
      .setDesc(`Only chosen spaces are synced. Chosen: ${settings.spaceIds.length}`)
      .addButton((button) =>
        button.setButtonText('Load spaces').onClick(() =>
          this.attempt(async () => {
            this.spaces = await this.plugin.createClient().spaces()
            this.display()
          }),
        ),
      )
    if (this.spaces) this.showSpaces(this.spaces)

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
      .setDesc('Changed notes become drafts with an open review without you starting it.')
      .addToggle((toggle) =>
        toggle.setValue(settings.autoSend).onChange(async (value) => {
          settings.autoSend = value
          await save()
        }),
      )
  }

  private showSpaces(spaces: { id: string; name: string; canWrite: boolean }[]): void {
    const settings = this.plugin.settings
    // A chosen space that f451 no longer lists must still be removable.
    const gone = settings.spaceIds
      .filter((id) => !spaces.some((space) => space.id === id))
      .map((id) => ({ id, name: `${id} (not available)`, canWrite: true }))

    for (const space of [...spaces, ...gone]) {
      new Setting(this.containerEl.createDiv({ cls: 'f451-space' }))
        .setName(space.name)
        .setDesc(space.canWrite ? '' : 'read only')
        .addToggle((toggle) =>
          toggle.setValue(settings.spaceIds.includes(space.id)).onChange(async (value) => {
            const others = settings.spaceIds.filter((id) => id !== space.id)
            settings.spaceIds = value ? [...others, space.id] : others
            await this.plugin.saveSettings()
          }),
        )
    }
    if (spaces.length === 0 && gone.length === 0) {
      this.containerEl.createEl('p', { text: 'f451 lists no spaces for this token.' })
    }
  }

  private async attempt(action: () => Promise<void>): Promise<void> {
    try {
      await action()
    } catch (error) {
      new Notice(`f451: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
