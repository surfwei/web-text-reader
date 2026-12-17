# Web Text Reader

English | [简体中文](./README.zh-CN.md)

Select a few words on a web page and press **Space** to start listening from that point. This Tampermonkey userscript highlights the text as it reads, so you can follow along without copying the article into another app.

## Contents

- [Install](#install)
- [Usage](#usage)
- [Voices and privacy](#voices-and-privacy)
- [Contributing](#contributing)
- [License](#license)

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) in your browser.
2. Open [web-text-reader.user.js](./web-text-reader.user.js) and copy the entire script, including the `// ==UserScript==` metadata block.
3. Create a new script in the Tampermonkey dashboard, replace the template with the copied code, then save and enable it.
4. Reload an article page. Look for **网页朗读** (Web Text Reader) in the bottom-right corner.

## Usage

The controls are labeled in Chinese. Use the labels below to find them on screen.

| To | Action |
| --- | --- |
| Start partway through an article | Select a few words and press **Space**. Reading starts at the beginning of the selection and continues past it without opening the panel. |
| Pause or resume | With playback active and no text selected, press **Space**. Text fields and buttons keep their usual keyboard behavior. |
| Read only the selection | Select the passage, open **网页朗读**, and click **只读选中** (selection only). |
| Read the whole article | Open **网页朗读** and click **读正文** (read article). |
| Return to the current passage | If scrolling manually has paused automatic following, click **回到朗读处** (return to reading position). |

These are the default keys. To change either binding, open **设置 → 快捷键** (Settings → Shortcuts), click the button showing its current keys, then press the new combination. Press **Esc** to cancel. To leave Space available for a video player, rebind or disable **起读、暂停与继续**. **恢复默认按键** restores both key combinations without changing their switches.

The **快速起读** shortcut defaults to **Alt + Shift + R** (**Option + Shift + R** on macOS). Like the **开始朗读** button beside a selection, it uses the range set under **设置 → 快速朗读** (Settings → Quick reading).

Highlighting and automatic scrolling are independent. Turn off following to keep the page still while playback continues. See the [Chinese glossary](./GLOSSARY.md) for terminology.

## Voices and privacy

- **Browser voices** need no API key. Availability depends on your browser and operating system; not all voices work offline.
- **Cloud voices** send the text to your chosen service. Configure Azure Speech, Xiaomi MiMo, or a trusted OpenAI-compatible speech endpoint under **设置 → 云端语音** (Settings → Cloud speech), then choose its voice under **语音** (Speech).

## Contributing

When reporting a problem, include your browser, voice provider, steps to reproduce, and expected behavior. For shortcut issues, note what was selected and which control had focus. Omit API keys and private text.

## License

This project has not declared an open-source license.
