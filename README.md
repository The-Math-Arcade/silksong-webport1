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

Build_02 also has an access-code-gated **ADMIN** menu with a direct download option for original save files (including `.dat` files). The admin list groups the versioned player save and its compatibility copy separately from settings and automatic backups. Silksong `.dat` saves can be decrypted, edited with the cheat and JSON field tools, then re-encrypted for the game; edits to a player save also update its matching compatibility copy. The max-health tool updates current health and the related saved max-health values together. Changes trigger a game reload, and cloud sync is attempted when logged in. These are save-backed changes, not live runtime cheats. The code only gates the page UI and is not a security boundary.

The `.dat` codec supports the Unity/C# serialized AES-encrypted format used by Silksong saves. The implementation uses [CryptoJS](https://github.com/brix/crypto-js) 4.2.0 (MIT; see [`vendor/crypto-js/LICENSE`](./vendor/crypto-js/LICENSE)); format research was cross-checked with [Silksaver](https://github.com/MartinShift/silksaver).

## 📝 Credits

If you host this build on any site other than **[manoob.top](https://manoob.top)**, please credit **Manoob**.
