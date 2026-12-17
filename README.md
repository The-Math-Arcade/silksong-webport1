# Hollow Knight: Silksong — WebGL Port by Manoob

> [!IMPORTANT]
> **This is an original port.** It is not related to the [port by bog](https://github.com/web-ports/hollow-knight-silksong)

> [!WARNING]
> **You must own an official copy of the game to play.**
> Get it on [Steam](https://store.steampowered.com/app/1030300/Hollow_Knight_Silksong/) or from the [official website](https://hollowknightsilksong.com/).

A web port of *Hollow Knight: Silksong* with rewritten shaders, built to look and play as close to the original game as possible.

Some minor rendering issues may still exist. If you find one, please [open an issue](../../issues) and it will be fixed as soon as possible.

## 🎮 Play

👉 **[hks.manoob.top](https://hks.manoob.top)**

## 📦 Builds

| Build | Recommended for | Memory usage |
|-------|-----------------|--------------|
| **Build_02** | Low-end PCs | Consistently **under 2 GB RAM** per tab |
| **Build_01** | Devices with **8 GB+ RAM** | **2-4.5GB RAM**, but offers a better experience |

- **Low-end device?** Use **Build_02**. It has been heavily optimized.
- **Have more than 8 GB of RAM?** Try **Build_01** for the best experience.

## 💾 Save backups

On a game page, use **SAVE** to download a JSON backup of the current browser save. Use **IMPORT** to select one of these backups and replace the current saves; the game reloads to apply it. When logged in, importing also replaces the cloud save. Without login, it updates only this browser.

Build_02 also has an access-code-gated **ADMIN** menu with a direct download option for original save files (including `.dat` files), save-backed cheat tools for recognized invincibility, resource, and progress fields in JSON saves, and a full JSON field editor. Current Unity-serialized binary save files remain available through the raw base64 editor but cannot be safely changed with these tools. Changes trigger a game reload, and cloud sync is attempted when logged in. These tools only affect fields already present in supported saves; they do not provide live runtime cheats. The code only gates the page UI and is not a security boundary. 

## 📝 Credits

If you host this build on any site other than **[manoob.top](https://manoob.top)**, please credit **Manoob**.
