# Linden Leaf AI Companion (Chromium Manifest V3 Extension)

Browser AI companion requires the **Linden Leaf AI Companion** extension in Chrome or Edge on Windows. It moves the matching AI tab to a dedicated companion window or opens the chosen provider there. Quotes from text selections and saved highlights are added to the draft for you to review and send.

## Why an External Browser Companion?

- Sign in on the AI website in the browser profile where you loaded the extension.
- Linden Leaf remembers the conversation tab for each book.
- Copy an AI reply and use `Alt+Shift+S` or **Save clipboard reply** to attach it to the original book note.

## Supported Sites

Built-in rules in [`adapters/rules.json`](adapters/rules.json) support:
- **ChatGPT** (`https://chatgpt.com/*`, `https://chat.openai.com/*`)
- **Gemini** (`https://gemini.google.com/*`)
- **Google AI Studio** (`https://aistudio.google.com/*`)
- **DeepSeek** (`https://chat.deepseek.com/*`)
- Custom HTTPS endpoints when explicitly granted by the user via `optional_host_permissions`.

## Setup (Windows Desktop)

1. In Linden Leaf, open **Settings → Voice & Assistant → Browser AI → Connect extension**. Select **Open Extension Folder**.
2. In the Chrome or Edge profile you use, open the browser’s Extensions page. Turn on **Developer mode**, select **Load unpacked**, and choose the folder from step 1. If an older copy is loaded from the same directory, reload it to version 1.0.2 or later.
3. Copy the extension ID shown on its card. Paste it in Linden Leaf and select **Register this installation**.
4. In the browser toolbar, open the Linden Leaf extension and select **Reconnect**. Back in Linden Leaf, select **Check connection** and continue when the extension is connected.

Repeat registration if the application is moved to a new directory. For a custom HTTPS provider, allow editor detection in Linden Leaf. Open that site and use **绑定当前页** in the extension popup to grant access to its origin.

## Security & Privacy Model

- Native Messaging (`com.lindenleaf.companion`) communicates through a Windows named pipe restricted to the current user. The host checks the registered extension ID and limits each message to 1 MiB.
- Browser access covers the listed providers and custom HTTPS origins you explicitly grant. Your sign-in stays within the browser.
