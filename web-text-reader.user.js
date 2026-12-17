// ==UserScript==
// @name         网页朗读
// @namespace    https://userscripts.local/web-text-reader
// @version      1.13.0
// @description  支持浏览器、Azure、小米 MiMo 与兼容接口，提供朗读高亮、自动滚动、划词入口和快捷键。
// @match        *://*/*
// @run-at       document-idle
// @noframes
// @sandbox      DOM
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      api.cognitive.microsoft.com
// @connect      api.xiaomimimo.com
// @connect      *
// @require      https://cdn.jsdelivr.net/npm/microsoft-cognitiveservices-speech-sdk@1.53.0/distrib/browser/microsoft.cognitiveservices.speech.sdk.bundle-min.js#sha256=ed52f4f8134ae69bfa7081090b8a21bec0562ef79962da2944bd8c4a4e321221
// ==/UserScript==

(() => {
  'use strict';

  const hostTag = 'web-text-reader-userscript';
  if (document.querySelector(hostTag)) return;

  const MAIN = 'main,[role="main"]';
  const HEADINGS = 'h1,h2,h3,h4,h5,h6';
  const BLOCK = `${HEADINGS},article,section,div,p,li,dt,dd,blockquote,address,figcaption,td,th`;
  const SKIP = 'script,style,noscript,template,nav,aside,footer,[role="navigation"],'
    + '[role="complementary"],[role="contentinfo"],form,button,input,select,textarea,pre,'
    + '[hidden],[inert],[aria-hidden="true"],.headerlink,.heading-anchor,.anchor-link';
  const HIGHLIGHT = 'web-text-reader-current';
  const WORD_HIGHLIGHT = 'web-text-reader-word';
  const highlights = typeof Highlight === 'function' ? CSS.highlights : null;
  const VOICE_KEY = 'voice';
  const MIMO_ENDPOINT = 'https://api.xiaomimimo.com/v1/chat/completions';
  const MIMO_MODEL = 'mimo-v2.5-tts';
  const CLOUD_PROVIDERS = new Map([
    ['azure', { label: 'Azure Speech', key: 'azureSpeech' }],
    ['mimo', { label: '小米 MiMo', key: 'mimoSpeech' }],
    ['compatible', { label: '自定义 · OpenAI 兼容', key: 'compatibleSpeech' }],
  ]);
  const CLOUD_VOICES = new Map([
    ['zh-CN-XiaoxiaoNeural', { provider: 'azure', language: 'zh', label: '晓晓 · 普通话' }],
    ['zh-CN-YunxiNeural', { provider: 'azure', language: 'zh', label: '云希 · 普通话' }],
    ['en-US-AvaMultilingualNeural', { provider: 'azure', language: 'mul', label: 'Ava · 多语言' }],
    ['compatible:voice', { provider: 'compatible', language: 'mul', label: '自定义音色' }],
  ]);
  for (const name of ['mimo_default', '冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean']) {
    const language = name === 'mimo_default' ? 'mul' : /^[A-Z]/.test(name) ? 'en' : 'zh';
    CLOUD_VOICES.set(`mimo:${name}`, { provider: 'mimo', language, label: name === 'mimo_default' ? 'MiMo 默认音色' : name });
  }
  const FOLLOW_KEY = 'followMode';
  const SENTENCE_COLOR = '#ffda69';
  const WORD_COLOR = '#1d4ed8';
  const SPEED_KEY = 'speed';
  const RATES = [0.75, 1, 1.25, 1.5, 2];
  const COMPACT_SETTINGS = '(max-width: 552px), (max-height: 400px)';
  /** Default key combinations, also used when resetting both bindings. */
  const DEFAULT_KEYS = { start: 'Alt+Shift+R', playback: 'Space' };
  const preference = (key, fallback) => typeof GM_getValue === 'function'
    ? GM_getValue(key, fallback) : fallback;
  const storedVoice = preference(VOICE_KEY, '');
  let voicePreference = typeof storedVoice === 'string' ? { voice: storedVoice } : storedVoice;
  let voices = [];

  function savePreference(key, value) {
    if (typeof GM_setValue !== 'function') return false;
    try {
      GM_setValue(key, value);
      return true;
    } catch (error) {
      console.warn('网页朗读：无法保存设置', error);
      return false;
    }
  }

  function pageRoot() {
    const main = [...document.querySelectorAll(MAIN)].find(element => element.getClientRects().length);
    const articles = (main || document).querySelectorAll('article');
    return articles.length === 1 && articles[0].getClientRects().length
      ? articles[0] : main || document.body;
  }

  function fragmentTarget() {
    const fragment = location.hash.slice(1).split(':~:', 1)[0];
    if (!fragment) return null;
    let id = fragment;
    try { id = decodeURIComponent(fragment); } catch { /* A literal % can be part of an ID. */ }
    const target = document.getElementById(id)
      || Array.prototype.find.call(document.getElementsByName(id), element => element.localName === 'a');
    if (!target) return null;
    const start = target.closest(HEADINGS) || target.closest('p,li') || target;
    return start.closest(SKIP) || !start.getClientRects().length
      || getComputedStyle(start).visibility !== 'visible' ? null : start;
  }

  function elementLanguage(element) {
    return element?.closest('[lang]')?.lang || document.documentElement.lang;
  }

  function selectedRange() {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const start = range.startContainer;
    return start.getRootNode() === document && !host.contains(start) ? range.cloneRange() : null;
  }

  function isEditable(node) {
    return node instanceof Element && (node.isContentEditable
      || node.closest('input,textarea,select,[role~="textbox"],[role~="combobox"]'));
  }

  function rangeElement(node) {
    return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  }

  function extractText(root, { start = root, range, selectedOnly = false } = {}) {
    // Reject excluded subtrees rather than generating text and trying to strip them later.
    const visibleNode = node => {
      if (range && !range.intersectsNode(node)) return NodeFilter.FILTER_REJECT;
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      const excluded = selectedOnly ? node.matches('[hidden],script,style,template')
        : node.matches(SKIP) || (node.localName === 'header' && !node.closest(`article,${MAIN}`));
      if (excluded) return NodeFilter.FILTER_REJECT;
      const style = getComputedStyle(node);
      return style.display === 'none' || style.visibility !== 'visible' || style.contentVisibility === 'hidden'
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    };
    if (visibleNode(root) === NodeFilter.FILTER_REJECT) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, visibleNode);
    walker.currentNode = start;
    const level = start !== root && start.matches(HEADINGS) ? Number(start.localName[1]) : null;
    let previousBlock;
    let lineBreak = false;
    let space = false;
    const spans = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE) {
        const startOffset = node === range?.startContainer ? range.startOffset : 0;
        const endOffset = node === range?.endContainer ? range.endOffset : node.length;
        const raw = node.data.slice(startOffset, endOffset);
        const content = raw.trim();
        const block = node.parentElement.closest(BLOCK);
        if (!content) {
          if (raw && block === previousBlock) space = true;
          continue;
        }
        const leading = raw.length - raw.trimStart().length;
        if (text) {
          if (lineBreak || block !== previousBlock) text += '\n';
          else if (space || leading) text += ' ';
        }
        spans.push({ node, start: text.length, offset: startOffset + leading, length: content.length });
        // Keep one code unit per source character so speech offsets map back to the DOM.
        text += content.replace(/\s/g, ' ');
        previousBlock = block;
        space = raw.length > leading + content.length;
        lineBreak = false;
      } else if (level && node.matches(HEADINGS) && Number(node.localName[1]) <= level) {
        break;
      } else if (node.localName === 'br') {
        lineBreak = true;
      }
    }
    return { text, spans };
  }

  function selectionSource(selection, onward) {
    if (!selection || selection.collapsed) return null;
    const ancestor = selection.commonAncestorContainer;
    if (!ancestor.isConnected) return null;
    const start = selection.startContainer;
    const element = start.nodeType === Node.ELEMENT_NODE ? start : start.parentElement;
    const language = elementLanguage(element);
    const root = onward
      ? element?.closest(`article,${MAIN}`) || document.body
      : (ancestor.nodeType === Node.ELEMENT_NODE ? ancestor : ancestor.parentElement || document.body);
    let range = selection;
    if (onward) {
      range = document.createRange();
      range.setStart(start, selection.startOffset);
      range.setEnd(root, root.childNodes.length);
    }
    const content = extractText(root, { range, selectedOnly: !onward });
    return content && { ...content, language, label: onward ? '从选中处起读' : '选中文字' };
  }

  function pageSource(fromFragment) {
    const start = fromFragment ? fragmentTarget() : null;
    if (fromFragment && !start) return null;
    const root = start
      ? (start.matches(`section,article,${MAIN}`) ? start : start.closest(`article,${MAIN}`) || document.body)
      : pageRoot();
    const content = extractText(root, { start: start || root });
    return content && { ...content, language: elementLanguage(start || root), label: fromFragment ? '链接位置' : '网页正文' };
  }

  function speechLanguage(text, hint) {
    const sample = text.slice(0, 500);
    const base = hint?.toLowerCase().split(/[-_]/, 1)[0];
    if (/\p{Script=Hiragana}|\p{Script=Katakana}/u.test(sample)) return base === 'ja' ? hint : 'ja-JP';
    if (/\p{Script=Hangul}/u.test(sample)) return base === 'ko' ? hint : 'ko-KR';
    if (/\p{Script=Han}/u.test(sample)) return ['zh', 'ja', 'ko', 'yue'].includes(base) ? hint : 'zh-CN';
    return hint || (/\p{Script=Latin}/u.test(sample) ? 'en-US' : navigator.language);
  }

  function nextBoundary(text, offset) {
    const limit = 160;
    let end = Math.min(offset + limit, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    const scan = text.slice(offset, end);
    const sentence = /\n|[。！？]+[”’」』）]*|[.!?]+["')\]]*(?=\s|$)/.exec(scan);
    if (sentence) return offset + sentence.index + (sentence[0] === '\n' ? 0 : sentence[0].length);
    if (end === text.length) return end;
    const space = scan.lastIndexOf(' ');
    return space >= limit / 3 ? offset + space : end;
  }

  const synth = window.speechSynthesis;
  const browserSpeech = Boolean(synth && window.SpeechSynthesisUtterance);
  const sdk = window.SpeechSDK;
  const cloudSpeech = Boolean(window.AudioContext && typeof GM_xmlhttpRequest === 'function');
  const supported = browserSpeech || cloudSpeech;
  let session = null;
  let savedSelection = null;

  const voiceKey = lang => lang.toLowerCase().replaceAll('_', '-');
  const voiceFamily = key => key.split('-', 1)[0].replace(/^cmn$/, 'zh');
  const voiceQuality = name => /natural|neural|premium|enhanced|高音质|高音質|增强|增強/i.test(name);

  function preferredLanguage() {
    return voicePreference.language ?? CLOUD_VOICES.get(voicePreference.voice)?.language
      ?? voices.find(({ voice }) => voice.voiceURI === voicePreference.voice)?.family ?? '';
  }

  function renderLanguages() {
    const selected = preferredLanguage();
    const languages = new Set(voices.map(entry => entry.family));
    for (const { language } of CLOUD_VOICES.values()) languages.add(language);
    if (selected) languages.add(selected);
    languages.delete('');
    const names = new Intl.DisplayNames('zh-CN', { type: 'language' });
    const options = Array.from(languages, code => [code, code === 'mul' ? '多语言' : names.of(code)]);
    options.sort((a, b) => a[1].localeCompare(b[1], 'zh-CN'));
    const list = document.createDocumentFragment();
    add(list, 'option', '自动识别').value = '';
    for (const [code, label] of options) add(list, 'option', label).value = code;
    languageSelect.replaceChildren(list);
    languageSelect.value = selected;
    renderVoiceOptions(selected);
  }

  function renderVoiceOptions(language) {
    const list = document.createDocumentFragment();
    const automatic = language === 'mul' || !browserSpeech ? '请选择音色' : '自动 · 优先高音质';
    add(list, 'option', automatic).value = '';
    if (language) {
      const browser = document.createElement('optgroup');
      browser.label = '浏览器音色';
      for (const { voice, family } of voices) {
        if (family === language) add(browser, 'option', `${voice.name} · ${voice.lang}${voice.localService ? '' : ' · 联机'}`).value = voice.voiceURI;
      }
      if (browser.children.length) list.append(browser);
      for (const [provider, service] of CLOUD_PROVIDERS) {
        const cloud = document.createElement('optgroup');
        cloud.label = service.label;
        const configuredVoice = provider === 'compatible' && language === 'mul' && preference(service.key, null)?.voice;
        for (const [id, entry] of CLOUD_VOICES) {
          if (entry.provider === provider && entry.language === language) add(cloud, 'option', configuredVoice || entry.label).value = id;
        }
        if (cloud.children.length) list.append(cloud);
      }
    }
    voiceSelect.replaceChildren(list);
    voiceSelect.value = voicePreference.voice;
    if (voiceSelect.selectedIndex < 0) voiceSelect.selectedIndex = 0;
    voiceSelect.disabled = voiceSelect.options.length === 1;
  }

  function updateSessionVoice() {
    if (!session) return;
    const { voice } = voicePreference;
    const provider = CLOUD_VOICES.get(voice)?.provider;
    if (provider) {
      if (session.cloud?.provider === provider) session.cloud.voice = voice;
    } else if (!session.cloud) {
      const language = preferredLanguage();
      if (language === 'mul') return;
      session.language = language || session.detectedLanguage;
      session.voice = chooseVoice(session.language);
    }
  }

  function refreshVoices() {
    if (!browserSpeech) return;
    const ordered = synth.getVoices().map(voice => {
      const key = voiceKey(voice.lang);
      return { voice, key, family: voiceFamily(key), rank: 2 * Number(voice.localService) + Number(voiceQuality(voice.name)) };
    }).sort((a, b) => b.rank - a.rank);
    if (ordered.length === voices.length && ordered.every(({ voice }, index) => voice === voices[index].voice)) return;
    voices = ordered;
    renderLanguages();
    updateSessionVoice();
  }

  function chooseVoice(language) {
    const key = voiceKey(language);
    const family = voiceFamily(key);
    return voices.find(({ voice }) => voice.voiceURI === voicePreference.voice)?.voice
      || voices.find(entry => entry.key === key)?.voice || voices.find(entry => entry.family === family)?.voice;
  }

  class CloudSpeechError extends Error {}

  function requestCloud(cloud, options) {
    const { label } = CLOUD_PROVIDERS.get(cloud.provider);
    return new Promise((resolve, reject) => {
      const fail = () => {
        cloud.request = null;
        reject(new CloudSpeechError(`${label} 连接失败，请检查网络和油猴的站点访问权限。`));
      };
      cloud.request = GM_xmlhttpRequest({
        ...options,
        method: 'POST',
        anonymous: true,
        redirect: 'error',
        onload: reply => {
          cloud.request = null;
          if (reply.status >= 200 && reply.status < 300) resolve(reply);
          else if (reply.status === 401 || reply.status === 403) reject(new CloudSpeechError(`${label} 未通过验证，请检查密钥和服务配置。`));
          else if (reply.status === 429) reject(new CloudSpeechError(`${label} 达到限额，请检查配额后重试。`));
          else reject(new CloudSpeechError(`${label} 请求失败（HTTP ${reply.status}）。`));
        },
        onerror: fail,
        onabort: fail,
      });
    });
  }

  async function synthesizeHttpSpeech(cloud, text) {
    const { settings } = cloud;
    if (cloud.provider === 'mimo') {
      const { response } = await requestCloud(cloud, {
        url: MIMO_ENDPOINT,
        headers: { 'Content-Type': 'application/json', 'api-key': settings.key },
        responseType: 'json',
        data: JSON.stringify({
          model: MIMO_MODEL,
          messages: [{ role: 'assistant', content: text }],
          audio: { format: 'wav', voice: cloud.voice.slice('mimo:'.length) },
          stream: false,
        }),
      });
      const data = response?.choices?.[0]?.message?.audio?.data;
      if (!data) throw new CloudSpeechError('小米 MiMo 没有返回音频。');
      const bytes = atob(data);
      const audio = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i++) audio[i] = bytes.charCodeAt(i);
      return audio.buffer;
    }
    const headers = { 'Content-Type': 'application/json' };
    if (settings.key) headers.Authorization = `Bearer ${settings.key}`;
    const { response } = await requestCloud(cloud, {
      url: settings.endpoint,
      headers,
      responseType: 'arraybuffer',
      data: JSON.stringify({ model: settings.model, voice: settings.voice, input: text, response_format: 'wav' }),
    });
    return response;
  }

  function azureSsml(text, voice, multiplier) {
    const rate = (multiplier - 1) * 100;
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
    const body = text.replace(/[&<>]/g, char => entities[char]).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ' ');
    return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${voice.slice(0, 5)}">`
      + `<voice name="${voice}"><prosody rate="${rate > 0 ? '+' : ''}${rate}%">${body}</prosody></voice></speak>`;
  }

  async function synthesizeAzure(active, text, multiplier) {
    const cloud = active.cloud;
    if (!cloud.client || Date.now() >= cloud.tokenUntil) {
      const { region, key } = cloud.settings;
      const { responseText: token } = await requestCloud(cloud, {
        url: `https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`,
        headers: { 'Ocp-Apim-Subscription-Key': key },
      });
      if (session !== active) return;
      const previous = cloud.client;
      cloud.client = null;
      previous?.close();
      const config = sdk.SpeechConfig.fromAuthorizationToken(token, region);
      config.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Riff24Khz16BitMonoPcm;
      config.setProperty(sdk.PropertyId.SpeechServiceResponse_RequestWordBoundary, 'true');
      cloud.client = new sdk.SpeechSynthesizer(config, null);
      cloud.tokenUntil = Date.now() + 8 * 60 * 1000;
    }
    let next = 0;
    const words = [];
    cloud.client.wordBoundary = (_sender, event) => {
      if (event.boundaryType !== sdk.SpeechSynthesisBoundaryType.Word || !event.text) return;
      // Azure's SSML offsets include markup. Locate the spoken word in the original text.
      const from = text.indexOf(event.text, next);
      if (from < 0) return;
      next = from + event.text.length;
      words.push({ from, to: next, at: event.audioOffset / 1e7 });
    };
    const audio = await new Promise((resolve, reject) => {
      const fail = () => reject(new CloudSpeechError('Azure 未能生成语音，请检查配额、区域和网络。'));
      cloud.client.speakSsmlAsync(azureSsml(text, cloud.voice, multiplier), result => {
        if (result.reason === sdk.ResultReason.SynthesizingAudioCompleted && result.audioData.byteLength) resolve(result.audioData);
        else fail();
      }, fail);
    });
    return { audio, words, rate: 1 };
  }

  async function speakCloudChunk(active, start, end, text) {
    const cloud = active.cloud;
    const { label } = CLOUD_PROVIDERS.get(cloud.provider);
    const speedValue = Number(speed.value);
    const multiplier = RATES.includes(speedValue) ? speedValue : 1;
    cloud.timeout = setTimeout(() => {
      if (session === active) finish(`${label} 生成语音超时，请重试。`);
    }, 30000);
    status(`正在生成云端语音 · ${label}…`);
    try {
      const result = cloud.provider === 'azure'
        ? await synthesizeAzure(active, text, multiplier)
        : { audio: await synthesizeHttpSpeech(cloud, text), words: null, rate: multiplier };
      if (session !== active) return;
      const buffer = await cloud.audio.decodeAudioData(result.audio);
      if (session !== active) return;
      cloud.clip = { buffer, start, end, textEnd: start + text.length, words: result.words, rate: result.rate, nextWord: 0 };
      playCloudClip(active);
    } catch (error) {
      if (session === active) finish(error instanceof CloudSpeechError ? error.message : `无法播放 ${label} 返回的音频，请检查服务配置。`);
    } finally {
      clearTimeout(cloud.timeout);
      cloud.timeout = 0;
    }
  }

  function trackCloudWords(active) {
    const cloud = active.cloud;
    const clip = cloud.clip;
    cloud.frame = 0;
    const elapsed = cloud.audio.currentTime - clip.startedAt;
    const previous = clip.nextWord;
    while (clip.nextWord < clip.words.length && clip.words[clip.nextWord].at <= elapsed) clip.nextWord++;
    if (clip.nextWord !== previous) {
      const { from, to } = clip.words[clip.nextWord - 1];
      showWord(active, clip.start + from, clip.start + to);
    }
    if (clip.nextWord < clip.words.length) cloud.frame = requestAnimationFrame(() => trackCloudWords(active));
  }

  function playCloudClip(active) {
    const cloud = active.cloud;
    const clip = cloud.clip;
    if (!clip || active.paused || cloud.audio.state !== 'running') return;
    if (!clip.node) {
      const node = cloud.audio.createBufferSource();
      node.buffer = clip.buffer;
      if (clip.rate !== 1) node.playbackRate.value = clip.rate;
      clip.buffer = null;
      node.connect(cloud.audio.destination);
      node.onended = () => {
        if (session !== active) return;
        cancelAnimationFrame(cloud.frame);
        cloud.frame = 0;
        cloud.clip = null;
        advance(active, clip.end);
      };
      clip.node = node;
      clip.startedAt = cloud.audio.currentTime;
      node.start();
      showChunk(active, clip.start, clip.textEnd);
    }
    if (!cloud.frame && clip.words?.length) trackCloudWords(active);
    status(`正在朗读：${active.label}`);
  }

  async function resumeCloud(active) {
    try {
      await active.cloud.audio.resume();
      if (session !== active || active.paused) return;
      if (active.cloud.clip) {
        playCloudClip(active);
        followReading(active);
      } else if (!active.cloud.timeout) speakNext(active);
      else status('正在生成云端语音…');
    } catch {
      if (session === active) finish('浏览器未能启用云端音频，请重新点击朗读。');
    }
  }

  const automaticScrolls = new WeakMap();

  function scrollDelta(top, bottom, viewTop, height, center) {
    if (!center) {
      const margin = Math.min(56, height / 8);
      if (top >= viewTop + margin && bottom <= viewTop + height - margin) return 0;
    }
    const delta = (top + bottom - height) / 2 - viewTop;
    return Math.abs(delta) < 3 ? 0 : delta;
  }

  function followReading(active, force = false) {
    const mode = followMode.value;
    if (settings.open || !active.currentRange || (!force && (mode === 'off' || active.paused || active.followPaused))) return;
    const center = force || mode === 'center';
    const range = active.currentRange;
    const line = range.getClientRects()[0];
    if (!line) return;
    let { top, bottom } = line;
    // Reveal the exact line, not the containing paragraph (which may span several screens).
    const pageScroller = document.scrollingElement;
    for (let el = range.startContainer.parentElement; el && el !== pageScroller && el !== document.documentElement; el = el.parentElement) {
      const height = el.clientHeight;
      if (!height || el.scrollHeight <= height || !/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) continue;
      const delta = scrollDelta(top, bottom, el.getBoundingClientRect().top + el.clientTop, height, center);
      if (!delta) continue;
      const previous = el.scrollTop;
      el.scrollBy({ top: delta, behavior: 'instant' });
      const offset = el.scrollTop;
      const moved = offset - previous;
      if (moved && manualFollow.checked) automaticScrolls.set(el, offset);
      top -= moved;
      bottom -= moved;
    }
    const viewport = window.visualViewport;
    const delta = scrollDelta(top, bottom, viewport?.offsetTop ?? 0, viewport?.height ?? document.documentElement.clientHeight, center);
    if (delta) {
      const previous = manualFollow.checked ? window.scrollY : null;
      window.scrollBy({ top: delta, behavior: 'instant' });
      if (previous !== null && window.scrollY !== previous) automaticScrolls.set(document, window.scrollY);
    }
  }

  function pauseFollowing(event) {
    if (!event.isTrusted || event.defaultPrevented || !session || session.followPaused || settings.open || followMode.value === 'off'
      || !manualFollow.checked || event.target === host) return;
    session.followPaused = true;
    updateReturnButton();
  }

  function updateReturnButton() {
    const visible = Boolean(session?.followPaused);
    if (!visible && shadow.activeElement === returnToReading) trigger.focus({ preventScroll: true });
    returnToReading.hidden = !visible;
  }

  function onScroll(event) {
    if (popupRange) queueSelectionAction();
    const target = event.target;
    const expected = automaticScrolls.get(target);
    if (expected !== undefined) {
      automaticScrolls.delete(target);
      if (expected === (target === document ? window.scrollY : target.scrollTop)) return;
    }
    if (target === document || target.contains?.(session?.currentRange?.startContainer ?? null)) pauseFollowing(event);
  }

  function showRange(active, from, to, name) {
    const mark = name ? new Highlight() : null;
    if (name === WORD_HIGHLIGHT) mark.priority = 1;
    let first = null;
    for (let i = active.spanIndex; i < active.spans.length; i++) {
      const { node, start, offset, length } = active.spans[i];
      if (start >= to) break;
      if (start + length <= from) continue;
      const last = offset + Math.min(length, to - start);
      if (!node.isConnected || last > node.length) continue;
      const range = document.createRange();
      range.setStart(node, offset + Math.max(0, from - start));
      range.setEnd(node, last);
      first ||= range;
      if (!mark) break;
      mark.add(range);
    }
    if (mark?.size) highlights.set(name, mark);
    return first;
  }

  function clearHighlights() {
    highlights?.delete(HIGHLIGHT);
    highlights?.delete(WORD_HIGHLIGHT);
  }

  function showChunk(active, start, end) {
    while (active.spanIndex < active.spans.length) {
      const span = active.spans[active.spanIndex];
      if (span.start + span.length > start) break;
      active.spanIndex++;
    }
    active.chunk = { start, end, wordStart: null, wordEnd: null };
    clearHighlights();
    active.currentRange = showRange(active, start, end, highlights && highlightMode.value !== 'off' ? HIGHLIGHT : null);
    followReading(active);
  }

  function showWord(active, start, end) {
    active.chunk.wordStart = start;
    active.chunk.wordEnd = end;
    highlights?.delete(WORD_HIGHLIGHT);
    const range = showRange(active, start, end, highlights && highlightMode.value === 'both' ? WORD_HIGHLIGHT : null);
    if (!range) return;
    active.currentRange = range;
    followReading(active);
  }

  function repaintHighlights() {
    clearHighlights();
    const chunk = session?.chunk;
    if (!highlights || !chunk || highlightMode.value === 'off') return;
    showRange(session, chunk.start, chunk.end, HIGHLIGHT);
    if (highlightMode.value === 'both' && chunk.wordStart !== null) {
      showRange(session, chunk.wordStart, chunk.wordEnd, WORD_HIGHLIGHT);
    }
  }

  function status(message) {
    if (feedback.textContent !== message) feedback.textContent = message;
  }

  function playbackControls() {
    if (!session && transport.contains(shadow.activeElement)) article.focus({ preventScroll: true });
    transport.hidden = !session;
    panel.dataset.playback = session ? (session.paused ? 'paused' : 'playing') : 'idle';
    pause.textContent = session?.paused ? '继续' : '暂停';
    updateReturnButton();
  }

  function finish(message, cancel = false) {
    const previous = session;
    session = null; // Invalidate callbacks before canceling the browser's utterance.
    clearHighlights();
    if (previous?.cloud) {
      const { clip, frame, timeout, request, client, audio } = previous.cloud;
      if (clip?.node) clip.node.onended = null;
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      request?.abort();
      client?.close();
      void audio.close();
    } else if (cancel && previous) {
      synth.cancel();
      if (previous.paused) synth.resume();
    }
    playbackControls();
    status(message);
  }

  function speakNext(active) {
    if (session !== active || active.paused) return;
    if (active.offset >= active.text.length) {
      finish('朗读完毕。');
      return;
    }

    const start = active.offset;
    const end = nextBoundary(active.text, start);
    const text = active.text.slice(start, end).trimEnd();
    if (active.cloud) {
      void speakCloudChunk(active, start, end, text);
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    active.utterance = utterance;
    utterance.lang = active.voice?.lang || active.language;
    if (active.voice) utterance.voice = active.voice;
    utterance.rate = Number(speed.value);
    utterance.onstart = () => {
      if (session !== active) return;
      showChunk(active, start, start + text.length);
      if (!active.paused) status(`正在朗读：${active.label}`);
    };
    let segments;
    let lastBoundary = -1;
    utterance.onboundary = ({ name, charIndex, charLength }) => {
      if (session !== active || active.utterance !== utterance || active.paused || !active.chunk
        || name !== 'word' || charIndex <= lastBoundary || charIndex >= text.length) return;
      let wordEnd = Math.min(charIndex + charLength, text.length);
      if (!charLength) {
        if (typeof Intl.Segmenter !== 'function') return;
        segments ||= new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text);
        const word = segments.containing(charIndex);
        if (!word?.isWordLike) return;
        wordEnd = word.index + word.segment.length;
      }
      if (!/[\p{L}\p{N}\p{M}]/u.test(text.slice(charIndex, wordEnd))) return;
      lastBoundary = charIndex;
      showWord(active, start + charIndex, start + wordEnd);
    };
    utterance.onend = () => {
      if (session !== active) return;
      active.utterance = null;
      advance(active, end);
    };
    utterance.onerror = event => {
      if (session !== active) return;
      const reason = event.error;
      if (reason === 'not-allowed') finish('浏览器阻止了播放，请点击朗读按钮重试。');
      else if (['language-unavailable', 'voice-unavailable', 'synthesis-unavailable'].includes(reason)) {
        finish(`没有可用的语音（${active.language}），请检查系统或浏览器的语音设置。`);
      } else finish(`无法朗读（${reason}），请检查语音设置后重试。`);
    };
    synth.speak(utterance);
  }

  function advance(active, end) {
    active.chunk = null;
    active.offset = end;
    if (active.paused) clearHighlights();
    else highlights?.delete(WORD_HIGHLIGHT);
    while (active.offset < active.text.length && /\s/.test(active.text[active.offset])) active.offset++;
    speakNext(active);
  }

  function play(source, emptyMessage, event) {
    if (!event.isTrusted) return;
    if (!source?.text) {
      status(emptyMessage);
      return;
    }
    if (popupRange) hideSelectionAction();
    const provider = CLOUD_VOICES.get(voicePreference.voice)?.provider;
    if (!provider && !voices.length) refreshVoices();
    const selected = preferredLanguage();
    if (!provider && selected === 'mul') {
      status('请先在「设置 → 语音」中选择多语言音色。');
      return;
    }
    const service = CLOUD_PROVIDERS.get(provider);
    const credentials = service ? preference(service.key, null) : null;
    if (service && (!cloudSpeech || (provider === 'azure' && !sdk))) {
      status(`${service.label} 不可用，请检查油猴脚本的权限与依赖。`);
      return;
    }
    if (service && !credentials) {
      status(`请先在「设置 → 云端语音」中配置 ${service.label}。`);
      return;
    }
    if (!provider && !browserSpeech) {
      status('此浏览器不支持浏览器音色，请在设置中选择云端音色。');
      return;
    }
    if (session) finish('', true);
    const detectedLanguage = speechLanguage(source.text, source.language);
    const language = selected || detectedLanguage;
    const voice = provider ? null : chooseVoice(language);
    const cloud = provider ? { provider, settings: credentials, voice: voicePreference.voice, audio: new AudioContext(), frame: 0 } : null;
    session = { ...source, detectedLanguage, language, voice, cloud, offset: 0, spanIndex: 0, paused: false, followPaused: false, utterance: null, chunk: null, currentRange: null };
    playbackControls();
    if (!panel.hidden) pause.focus({ preventScroll: true });
    status(`正在启动：${source.label}`);
    if (cloud) void resumeCloud(session);
    else speakNext(session);
  }

  const host = document.createElement(hostTag);
  host.lang = 'zh-CN';
  host.dir = 'ltr';
  const shadow = host.attachShadow({ mode: 'open' });
  const css = `
    :host {
      all: initial !important;
      position: fixed !important;
      right: max(12px, env(safe-area-inset-right)) !important;
      bottom: max(12px, env(safe-area-inset-bottom)) !important;
      z-index: 2147483647 !important;
      display: grid !important;
      justify-items: end !important;
      gap: 8px !important;
      width: max-content !important;
      max-width: calc(100vw - 24px) !important;
      font: 14px/1.43 "IBM Plex Sans", "Helvetica Neue", system-ui, sans-serif !important;
      color: #161616 !important;
      color-scheme: light !important;
      --reader-ink: #161616;
      --reader-muted: #525252;
      --reader-line: #e0e0e0;
      --reader-control-line: #8d8d8d;
      --reader-surface: #fff;
      --reader-layer: #f4f4f4;
      --reader-hover: #e8e8e8;
      --reader-accent: #0f62fe;
      --reader-accent-hover: #0353e9;
      --reader-link: #0043ce;
    }
    [hidden] { display: none !important; }
    .panel, .settings {
      color: var(--reader-ink);
      background: var(--reader-layer);
      border: 1px solid var(--reader-line);
      box-shadow: 0 4px 16px #16161626;
      box-sizing: border-box;
    }
    .panel {
      grid-row: 1;
      inline-size: min(320px, calc(100vw - 24px));
      max-block-size: 70vh;
      max-block-size: 70dvh;
      overflow: auto;
      padding: 16px;
    }
    .player-header, .settings-header, .settings-footer, .follow {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
    }
    .player-title { margin: 0; font-size: 16px; font-weight: 600; }
    .sources, .transport { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .transport { margin-bottom: 16px; }
    .section-label { margin: 0 0 8px; color: var(--reader-muted); font-size: 12px; }
    button, select, .field input[type="text"] {
      box-sizing: border-box;
      min-block-size: 40px;
      padding: 8px 12px;
      border: 1px solid var(--reader-control-line);
      border-radius: 0;
      background: var(--reader-surface);
      color: inherit;
      font: inherit;
      cursor: pointer;
    }
    select, .field input[type="text"] { border: 0; border-block-end: 1px solid var(--reader-control-line); }
    button:hover:not(:disabled), select:hover:not(:disabled) { background: var(--reader-hover); }
    button:disabled, select:disabled { opacity: 0.52; cursor: default; }
    .primary, .panel[data-playback="idle"] .read-page {
      background: var(--reader-accent);
      color: #fff;
      border-color: var(--reader-accent);
      font-weight: 500;
    }
    .primary:hover:not(:disabled), .panel[data-playback="idle"] .read-page:hover:not(:disabled) {
      background: var(--reader-accent-hover);
    }
    .launcher { grid-row: 2; display: flex; align-items: center; justify-content: end; gap: 8px; }
    .trigger, .resume-follow { min-block-size: 48px; padding-inline: 16px; box-shadow: 0 2px 8px #16161626; }
    .selection-action {
      position: fixed;
      box-shadow: 0 2px 8px #16161626;
      white-space: nowrap;
      touch-action: manipulation;
    }
    .quiet { border-color: transparent; background: transparent; color: var(--reader-link); }
    .status {
      display: flex;
      align-items: baseline;
      gap: 8px;
      margin: 8px 0 12px;
      color: var(--reader-muted);
      overflow-wrap: anywhere;
    }
    .status::before { content: ""; flex: 0 0 8px; block-size: 8px; margin-block-start: 6px; align-self: flex-start; border-radius: 50%; background: #6f6f6f; }
    .panel[data-playback="playing"] .status::before { background: var(--reader-accent); }
    .panel[data-playback="paused"] .status::before { background: #8e6a00; }
    :is(button, select, input):focus-visible { outline: 2px solid var(--reader-accent); outline-offset: 2px; }
    .primary:focus-visible { outline-color: #fff; outline-offset: -4px; }

    .settings {
      position: fixed;
      inset: 0;
      margin: auto;
      inline-size: min(720px, calc(100vw - 32px));
      max-inline-size: none;
      block-size: min(500px, calc(100vh - 32px));
      block-size: min(500px, calc(100dvh - 32px));
      padding: 0;
      max-block-size: none;
      overflow: hidden;
      font: inherit;
    }
    .settings[open] { display: flex; flex-direction: column; }
    .settings:modal { overscroll-behavior: contain; }
    .settings::backdrop { background: #16161680; overflow: hidden; overscroll-behavior: contain; }
    .settings-header, .settings-footer { flex: none; }
    .settings-header { align-items: flex-start; border-bottom: 1px solid var(--reader-line); }
    .settings-header h1 { margin: 16px 0 16px 24px; font-size: 24px; font-weight: 400; line-height: 1.33; }
    .close-settings { flex: none; inline-size: 48px; block-size: 48px; padding: 0; color: var(--reader-ink); font-size: 24px; line-height: 1; }
    .close-settings:focus-visible { outline-offset: -2px; }
    .settings-body { display: grid; flex: 1; min-block-size: 0; grid-template: "page tabs" minmax(0, 1fr) / minmax(0, 1fr) 156px; }
    .settings-pages { grid-area: page; min-inline-size: 0; overflow: auto; overscroll-behavior: contain; padding: 20px 24px; }
    .settings-tabs { grid-area: tabs; display: flex; flex-direction: column; gap: 4px; min-inline-size: 0; overflow: auto; overscroll-behavior: contain; scroll-padding: 4px; padding: 12px; border-inline-start: 1px solid var(--reader-line); background: var(--reader-surface); }
    .settings-tab { position: relative; border-color: transparent; background: transparent; text-align: start; white-space: nowrap; }
    .settings-tab[aria-selected="true"] { background: var(--reader-hover); color: var(--reader-link); }
    .settings-tab[aria-selected="true"]::after { content: ""; position: absolute; inset: 0 0 0 auto; border-inline-end: 3px solid var(--reader-accent); }
    .settings-group { display: grid; align-content: start; gap: 10px; min-inline-size: 0; max-inline-size: 460px; margin: 0; border: 0; padding: 0; }
    .settings-group legend { padding: 0; margin-bottom: 8px; font-size: 16px; font-weight: 600; color: var(--reader-ink); }
    .colors { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .color-field, .field { display: grid; gap: 4px; min-inline-size: 0; }
    .color-field label, .field label { font-size: 12px; color: var(--reader-muted); }
    .color-field input { box-sizing: border-box; inline-size: 100%; block-size: 40px; padding: 4px 8px; border: 0; border-block-end: 1px solid var(--reader-control-line); border-radius: 0; background: var(--reader-surface); cursor: pointer; }
    .color-preview { padding: 0 4px; font-size: 12px; justify-self: start; }
    .reset-colors { justify-self: start; }
    .field :is(select, input[type="text"]) { inline-size: 100%; min-inline-size: 0; font-size: 16px; text-overflow: ellipsis; }
    .field input[type="text"] { cursor: text; }
    .cloud-actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .follow { padding: 8px 12px; background: var(--reader-surface); cursor: pointer; }
    .follow span { display: grid; gap: 2px; min-inline-size: 0; }
    .follow strong { font-weight: 600; }
    .follow:has(input:disabled) { opacity: 0.62; cursor: default; }
    .follow input { flex: none; inline-size: 18px; block-size: 18px; margin: 0; accent-color: var(--reader-accent); }
    .help, .settings-note { margin: 0; color: var(--reader-muted); font-size: 12px; overflow-wrap: anywhere; }
    .settings-footer { margin: 0; padding-inline-start: 24px; border-top: 1px solid var(--reader-line); }
    .settings-footer button { flex: none; min-inline-size: 112px; min-block-size: 56px; padding-inline: 16px; text-align: start; }
    @media ${COMPACT_SETTINGS} {
      .settings-body { grid-template: "tabs" auto "page" minmax(0, 1fr) / minmax(0, 1fr); }
      .settings-tabs { flex-direction: row; padding: 6px 12px; border-inline-start: 0; border-block-end: 1px solid var(--reader-line); }
      .settings-tab { flex: none; }
      .settings-tab[aria-selected="true"]::after { inset: auto 0 0; border: 0; border-block-end: 3px solid var(--reader-accent); }
    }
    @media (pointer: coarse) { button, select, .field input[type="text"], .follow { min-block-size: 48px; } .color-field input { block-size: 48px; } }
    @media (max-width: 360px) {
      .settings-header h1 { margin-inline-start: 16px; }
      .settings-pages { padding-inline: 16px; }
      .settings-footer { padding-inline-start: 16px; }
    }
  `;
  function applyStyle(target, rules) {
    if ('adoptedStyleSheets' in target && 'replaceSync' in CSSStyleSheet.prototype) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(rules);
      target.adoptedStyleSheets = [...target.adoptedStyleSheets, sheet];
      return updated => sheet.replaceSync(updated);
    } else {
      const style = document.createElement('style');
      style.textContent = rules;
      (target.head || target).append(style);
      return updated => { style.textContent = updated; };
    }
  }

  applyStyle(shadow, css);
  const setHighlightStyle = highlights && applyStyle(document, '');
  let appliedSentenceColor;
  let appliedWordColor;

  function foregroundFor(background) {
    const channel = index => {
      const value = Number.parseInt(background.slice(index, index + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
    return luminance >= Math.sqrt(0.05 * 1.05) - 0.05 ? '#000' : '#fff';
  }

  function applyHighlightColors() {
    const sentence = sentenceColor.value;
    const word = wordColor.value;
    if (sentence === appliedSentenceColor && word === appliedWordColor) return;
    appliedSentenceColor = sentence;
    appliedWordColor = word;
    const sentenceText = foregroundFor(sentence);
    const wordText = foregroundFor(word);
    sentencePreview.style.backgroundColor = sentence;
    sentencePreview.style.color = sentenceText;
    wordPreview.style.backgroundColor = word;
    wordPreview.style.color = wordText;
    setHighlightStyle?.(`
      ::highlight(${HIGHLIGHT}) { background-color: ${sentence}; color: ${sentenceText}; text-decoration: underline; }
      ::highlight(${WORD_HIGHLIGHT}) { background-color: ${word}; color: ${wordText}; text-decoration: underline double; }
      @media (forced-colors: active) {
        ::highlight(${HIGHLIGHT}) { background-color: Canvas; color: CanvasText; }
        ::highlight(${WORD_HIGHLIGHT}) { background-color: Highlight; color: HighlightText; }
      }
    `);
  }

  function add(parent, tag, text = '') {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    parent.append(element);
    return element;
  }

  function button(parent, text, action) {
    const element = add(parent, 'button', text);
    element.type = 'button';
    element.addEventListener('click', action);
    return element;
  }

  const launcher = add(shadow, 'div');
  launcher.className = 'launcher';
  const trigger = button(launcher, '网页朗读', () => {
    panel.hidden = !panel.hidden;
    trigger.setAttribute('aria-expanded', String(!panel.hidden));
    if (panel.hidden) savedSelection = null;
    else refreshFragment();
  });
  trigger.className = 'trigger primary';
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', 'reader-controls');
  const returnToReading = button(launcher, '回到朗读处', () => {
    if (!session) return;
    session.followPaused = false;
    followReading(session, true);
    updateReturnButton();
  });
  returnToReading.className = 'resume-follow';

  const panel = add(shadow, 'section');
  panel.id = 'reader-controls';
  panel.className = 'panel';
  panel.hidden = true;
  panel.setAttribute('aria-label', '网页朗读控制');
  const playerHeader = add(panel, 'div');
  playerHeader.className = 'player-header';
  add(playerHeader, 'h2', '网页朗读').className = 'player-title';
  const settingsButton = button(playerHeader, '设置', () => {
    hideSelectionAction();
    refreshVoices();
    refreshCloudSettings('', true);
    settings.showModal();
    activeSettingsPage.tab.focus({ preventScroll: true });
    revealActiveSettingsTab();
  });
  settingsButton.className = 'quiet';
  settingsButton.setAttribute('aria-haspopup', 'dialog');
  settingsButton.setAttribute('aria-controls', 'reader-settings');
  const feedback = add(panel, 'p');
  feedback.className = 'status';
  feedback.setAttribute('role', 'status');
  const transport = add(panel, 'div');
  transport.className = 'transport';
  add(panel, 'p', '朗读范围').className = 'section-label';
  const sources = add(panel, 'div');
  sources.className = 'sources';
  function playSelection(event, onward, range = selectedRange() || savedSelection) {
    if (!event.isTrusted) return false;
    const source = selectionSource(range, onward);
    if (!source?.text) {
      status('请先在网页上选中文字。');
      return false;
    }
    savedSelection = range;
    if (highlights) window.getSelection().removeAllRanges();
    play(source, '', event);
    return true;
  }

  let popupRange = null;
  let popupFrame = 0;
  let selectionPointer = null;
  const selectionAction = button(shadow, '开始朗读', event => {
    const range = popupRange;
    hideSelectionAction();
    if (!range) return;
    if (panel.hidden) trigger.click();
    playSelection(event, quickScope.value === 'onward', range);
  });
  selectionAction.className = 'selection-action primary';
  selectionAction.hidden = true;
  // Keep the selection when a pointer activates the button.
  selectionAction.addEventListener('pointerdown', event => {
    if (event.button === 0) event.preventDefault();
  });

  function hideSelectionAction() {
    popupRange = null;
    selectionAction.hidden = true;
    if (popupFrame) cancelAnimationFrame(popupFrame);
    popupFrame = 0;
  }

  function positionSelectionAction() {
    popupFrame = 0;
    const range = selectedRange();
    if (!range || document.designMode === 'on' || isEditable(document.activeElement)
      || isEditable(rangeElement(range.startContainer)) || isEditable(rangeElement(range.endContainer))
      || !range.toString().trim()) {
      hideSelectionAction();
      return;
    }
    popupRange = range;
    const viewport = window.visualViewport;
    const left = viewport?.offsetLeft ?? 0;
    const top = viewport?.offsetTop ?? 0;
    const right = left + (viewport?.width ?? document.documentElement.clientWidth);
    const bottom = top + (viewport?.height ?? document.documentElement.clientHeight);
    const selection = window.getSelection();
    const backward = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset;
    const rects = range.getClientRects();
    let anchor;
    for (let i = backward ? 0 : rects.length - 1; i >= 0 && i < rects.length; i += backward ? 1 : -1) {
      const rect = rects[i];
      if (rect.width > 0 && rect.height > 0 && rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom) {
        anchor = rect;
        break;
      }
    }
    selectionAction.hidden = !anchor;
    if (!anchor) return;
    const width = selectionAction.offsetWidth;
    const height = selectionAction.offsetHeight;
    const edge = 8;
    const x = backward ? anchor.left : anchor.right - width / 2;
    const below = anchor.bottom + edge;
    const y = below + height <= bottom - edge ? below : anchor.top - height - edge;
    selectionAction.style.left = `${Math.max(left + edge, Math.min(x, right - width - edge))}px`;
    selectionAction.style.top = `${Math.max(top + edge, Math.min(y, bottom - height - edge))}px`;
  }

  function queueSelectionAction() {
    if (supported && selectionPopup.checked && !settings.open && selectionPointer === null && !popupFrame) {
      popupFrame = requestAnimationFrame(positionSelectionAction);
    }
  }

  const article = button(sources, '读正文', event => play(pageSource(false), '这一页没有可朗读的正文。', event));
  article.className = 'read-page';
  const fromSelection = button(sources, '从选中处读', event => playSelection(event, true));
  const selection = button(sources, '只读选中', event => playSelection(event, false));
  const fragment = button(sources, '读链接位置', event => play(pageSource(true), '找不到链接指向的可朗读内容。', event));

  function togglePlayback() {
    const active = session;
    if (!active) return;
    active.paused = !active.paused;
    if (active.cloud) {
      if (active.paused) {
        cancelAnimationFrame(active.cloud.frame);
        active.cloud.frame = 0;
        void active.cloud.audio.suspend();
        status('已暂停。');
      } else void resumeCloud(active);
    } else if (active.paused) {
      synth.pause();
      status('已暂停。');
    } else {
      synth.resume();
      status(`正在朗读：${active.label}`);
      if (!active.utterance) speakNext(active);
      else followReading(active);
    }
    playbackControls();
  }
  const pause = button(transport, '暂停', togglePlayback);
  pause.className = 'primary';
  const stop = button(transport, '停止', () => finish('已停止。', true));

  const settings = add(shadow, 'dialog');
  settings.id = 'reader-settings';
  settings.className = 'settings';
  settings.setAttribute('aria-labelledby', 'reader-settings-title');
  settings.setAttribute('closedby', 'any');
  settings.addEventListener('close', () => { if (session) followReading(session); });
  const settingsHeader = add(settings, 'header');
  settingsHeader.className = 'settings-header';
  add(settingsHeader, 'h1', '朗读设置').id = 'reader-settings-title';
  const closeSettings = add(settingsHeader, 'button', '×');
  closeSettings.className = 'quiet close-settings';
  closeSettings.type = 'submit';
  closeSettings.setAttribute('form', 'reader-settings-close');
  closeSettings.setAttribute('aria-label', '关闭设置');

  const settingsBody = add(settings, 'div');
  settingsBody.className = 'settings-body';
  const settingsTabs = add(settingsBody, 'div');
  settingsTabs.className = 'settings-tabs';
  settingsTabs.setAttribute('role', 'tablist');
  settingsTabs.setAttribute('aria-label', '设置分类');
  const settingsPages = add(settingsBody, 'div');
  settingsPages.className = 'settings-pages';
  const settingPages = [];
  let activeSettingsPage;
  const compactSettings = matchMedia(COMPACT_SETTINGS);
  const syncTabOrientation = () => {
    settingsTabs.setAttribute('aria-orientation', compactSettings.matches ? 'horizontal' : 'vertical');
    revealActiveSettingsTab();
  };
  compactSettings.addEventListener('change', syncTabOrientation);
  syncTabOrientation();

  function revealActiveSettingsTab() {
    if (settings.open) activeSettingsPage.tab.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
  }

  function showSettingsPage(page) {
    if (page === activeSettingsPage) return;
    if (activeSettingsPage) {
      activeSettingsPage.tab.setAttribute('aria-selected', 'false');
      activeSettingsPage.tab.tabIndex = -1;
      activeSettingsPage.panel.hidden = true;
    }
    activeSettingsPage = page;
    page.tab.setAttribute('aria-selected', 'true');
    page.tab.tabIndex = 0;
    page.panel.hidden = false;
    settingsPages.scrollTop = 0;
    revealActiveSettingsTab();
  }

  settingsTabs.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const horizontal = compactSettings.matches;
    const current = settingPages.indexOf(activeSettingsPage);
    let index;
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = settingPages.length - 1;
    else if (event.key === (horizontal ? 'ArrowRight' : 'ArrowDown')) index = (current + 1) % settingPages.length;
    else if (event.key === (horizontal ? 'ArrowLeft' : 'ArrowUp')) index = (current + settingPages.length - 1) % settingPages.length;
    else return;
    event.preventDefault();
    const page = settingPages[index];
    showSettingsPage(page);
    page.tab.focus({ preventScroll: true });
  });

  function settingsPage(id, title) {
    const page = {};
    page.tab = button(settingsTabs, title, () => showSettingsPage(page));
    page.tab.id = `reader-settings-tab-${id}`;
    page.tab.className = 'settings-tab';
    page.tab.setAttribute('role', 'tab');
    page.panel = add(settingsPages, 'div');
    page.panel.setAttribute('role', 'tabpanel');
    page.panel.setAttribute('aria-labelledby', page.tab.id);
    settingPages.push(page);
    if (!activeSettingsPage) showSettingsPage(page);
    else {
      page.tab.setAttribute('aria-selected', 'false');
      page.tab.tabIndex = -1;
      page.panel.hidden = true;
    }
    const fieldset = add(page.panel, 'fieldset');
    fieldset.className = 'settings-group';
    add(fieldset, 'legend', title);
    return fieldset;
  }

  function selectField(parent, title, key, options = [], fallback) {
    const field = add(parent, 'div');
    field.className = 'field';
    const label = add(field, 'label', title);
    const input = add(field, 'select');
    label.htmlFor = input.id = `reader-${key}`;
    for (const [value, text] of options) add(input, 'option', text).value = String(value);
    if (fallback !== undefined) {
      input.value = String(preference(key, fallback));
      if (input.selectedIndex < 0) input.value = String(fallback);
    }
    return input;
  }

  function toggleField(parent, title, key, description, defaultChecked, update) {
    const label = add(parent, 'label');
    label.className = 'follow';
    const text = add(label, 'span');
    const titleNode = add(text, 'strong', title);
    titleNode.id = `reader-${key}-label`;
    const help = add(text, 'small', description);
    help.id = `reader-${key}-help`;
    help.className = 'help';
    const input = add(label, 'input');
    input.type = 'checkbox';
    input.id = `reader-${key}`;
    input.checked = preference(key, defaultChecked);
    input.setAttribute('aria-labelledby', titleNode.id);
    input.setAttribute('aria-describedby', help.id);
    input.addEventListener('change', () => {
      persistSetting(key, input.checked);
      update?.();
    });
    return input;
  }

  const playbackSettings = settingsPage('speech', '语音');
  const languageSelect = selectField(playbackSettings, '语言', 'voice-language');
  const voiceSelect = selectField(playbackSettings, '音色', VOICE_KEY);
  const speed = selectField(playbackSettings, '语速', SPEED_KEY, RATES.map(rate => [rate, `${rate}×`]), 1.5);
  renderLanguages();
  languageSelect.addEventListener('change', event => {
    if (!event.isTrusted) return;
    const language = languageSelect.value;
    voicePreference = { language, voice: '' };
    renderVoiceOptions(language);
    persistSetting(VOICE_KEY, voicePreference);
    updateSessionVoice();
  });
  speed.addEventListener('change', () => persistSetting(SPEED_KEY, Number(speed.value)));
  voiceSelect.addEventListener('change', event => {
    if (!event.isTrusted) return;
    voicePreference = { language: preferredLanguage(), voice: voiceSelect.value };
    persistSetting(VOICE_KEY, voicePreference);
    updateSessionVoice();
  });
  add(playbackSettings, 'p', '先选语言，再选音色；「自动识别」会按原文选用浏览器音色。').className = 'help';
  add(playbackSettings, 'p', '语速和同一服务的音色从下一句生效；更换服务商在下次起读时生效。').className = 'help';

  const cloudSettings = settingsPage('cloud', '云端语音');
  const providerSelect = selectField(cloudSettings, '服务商', 'cloudProvider',
    Array.from(CLOUD_PROVIDERS, ([id, service]) => [id, service.label]), 'azure');
  let settingsProvider = providerSelect.value;
  const cloudStatus = add(cloudSettings, 'p');
  cloudStatus.id = 'reader-cloud-status';
  cloudStatus.className = 'help';
  cloudStatus.setAttribute('role', 'status');
  const cloudDetails = add(cloudSettings, 'p');
  cloudDetails.className = 'help';

  function cloudField(id, title) {
    const field = add(cloudSettings, 'div');
    field.className = 'field';
    const label = add(field, 'label', title);
    const input = add(field, 'input');
    label.htmlFor = input.id = `reader-cloud-${id}`;
    input.type = 'text';
    input.autocomplete = 'off';
    input.autocapitalize = 'none';
    input.setAttribute('autocorrect', 'off');
    input.spellcheck = false;
    input.setAttribute('aria-describedby', cloudStatus.id);
    input.addEventListener('input', () => {
      if (!input.hasAttribute('aria-invalid')) return;
      input.removeAttribute('aria-invalid');
      refreshCloudSettings();
    });
    return input;
  }

  const cloudRegion = cloudField('region', 'Azure Speech 区域（例如 eastus）');
  const cloudEndpoint = cloudField('endpoint', '语音接口 URL（完整的 /v1/audio/speech 地址）');
  cloudEndpoint.inputMode = 'url';
  const cloudModel = cloudField('model', '模型 ID');
  const cloudVoice = cloudField('voice', '音色 ID');
  const compatibleFields = { endpoint: cloudEndpoint, model: cloudModel, voice: cloudVoice };

  function invalidCloudField(input, message) {
    input.setAttribute('aria-invalid', 'true');
    refreshCloudSettings(message);
    input.focus();
  }

  function compatibleEndpoint(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash ? url : null;
    } catch {
      return null;
    }
  }

  const cloudActions = add(cloudSettings, 'div');
  cloudActions.className = 'cloud-actions';
  const configureCloud = button(cloudActions, '配置…', event => {
    if (!event.isTrusted) return;
    const service = CLOUD_PROVIDERS.get(settingsProvider);
    let config;
    let destination;
    if (settingsProvider === 'azure') {
      const region = cloudRegion.value.trim().toLowerCase();
      if (!/^[a-z][a-z0-9-]{1,30}$/.test(region)) {
        invalidCloudField(cloudRegion, '请输入区域代码，例如 eastus。');
        return;
      }
      config = { region };
      destination = `https://${region}.api.cognitive.microsoft.com`;
    } else if (settingsProvider === 'mimo') {
      config = {};
      destination = new URL(MIMO_ENDPOINT).origin;
    } else {
      const endpoint = compatibleEndpoint(cloudEndpoint.value.trim());
      if (!endpoint) {
        invalidCloudField(cloudEndpoint, '请填写不含用户名、密码、查询参数或片段的 HTTPS 地址。');
        return;
      }
      const model = cloudModel.value.trim();
      const voice = cloudVoice.value.trim();
      if (!model || !voice) {
        invalidCloudField(model ? cloudVoice : cloudModel, model ? '请输入音色 ID。' : '请输入模型 ID。');
        return;
      }
      config = { endpoint: endpoint.href, model, voice };
      destination = endpoint.origin;
    }
    // Native prompt keeps the credential outside the page's DOM.
    const optional = settingsProvider === 'compatible';
    const key = prompt(`${service.label} 的 API 密钥${optional ? '（无需鉴权可留空）' : ''}。朗读将请求 ${destination}，密钥只保存在油猴中。`)?.trim();
    if (key == null) return;
    if (!key && !optional) {
      refreshCloudSettings('密钥不能为空。');
      return;
    }
    const saved = savePreference(service.key, { ...config, key });
    refreshCloudSettings(saved ? '' : '未能将配置保存到油猴。', saved);
    if (saved && optional) renderVoiceOptions(preferredLanguage());
  });
  const clearCloud = button(cloudActions, '清除配置', event => {
    const service = CLOUD_PROVIDERS.get(settingsProvider);
    if (!event.isTrusted || !confirm(`清除 ${service.label} 配置？正在使用该服务的朗读会停止。`)) return;
    const saved = savePreference(service.key, null);
    if (saved && session?.cloud?.provider === settingsProvider) finish('已停止。', true);
    refreshCloudSettings(saved ? '' : '未能清除油猴中的配置。', saved);
    if (saved) {
      if (settingsProvider === 'compatible') renderVoiceOptions(preferredLanguage());
      configureCloud.focus();
    }
  });
  clearCloud.className = 'quiet';
  add(cloudSettings, 'p', '配置后在「语音」中选择该服务的音色。起读时，只有被选中的服务会收到要读的文字，可能产生费用。').className = 'help';
  providerSelect.addEventListener('change', event => {
    if (!event.isTrusted) return;
    settingsProvider = providerSelect.value;
    persistSetting('cloudProvider', settingsProvider);
    refreshCloudSettings('', true);
  });
  refreshCloudSettings('', true);

  function refreshCloudSettings(message = '', syncFields = false) {
    const service = CLOUD_PROVIDERS.get(settingsProvider);
    const config = preference(service.key, null);
    const isAzure = settingsProvider === 'azure';
    const isMimo = settingsProvider === 'mimo';
    cloudStatus.textContent = `${config ? '已保存配置' : '尚未配置'} · ${service.label}。${message}`;
    cloudDetails.textContent = isAzure ? 'Azure 提供逐词时间，可同步当前词高亮。'
      : isMimo ? `${MIMO_MODEL} · 支持整句高亮。`
        : '使用可信 HTTPS 接口。若油猴询问权限，只允许该服务的域名。音色在「多语言」下，支持整句高亮。';
    configureCloud.textContent = config ? '修改配置…' : '配置…';
    clearCloud.disabled = !config;
    if (!syncFields) return;
    cloudRegion.parentElement.hidden = !isAzure;
    cloudRegion.value = config?.region || '';
    cloudRegion.removeAttribute('aria-invalid');
    for (const [name, input] of Object.entries(compatibleFields)) {
      input.parentElement.hidden = isAzure || isMimo;
      input.value = config?.[name] || '';
      input.removeAttribute('aria-invalid');
    }
  }

  const highlightSettings = settingsPage('highlight', '朗读高亮');
  const highlightMode = selectField(highlightSettings, '高亮模式', 'highlightMode', [
    ['both', '当前句 + 当前词'], ['sentence', '只标当前句'], ['off', '关闭'],
  ], 'both');
  highlightMode.addEventListener('change', () => {
    persistSetting('highlightMode', highlightMode.value);
    repaintHighlights();
  });
  const colors = add(highlightSettings, 'div');
  colors.className = 'colors';
  function colorField(title, sample, key, defaultColor) {
    const field = add(colors, 'div');
    field.className = 'color-field';
    const label = add(field, 'label', title);
    const input = add(field, 'input');
    input.type = 'color';
    label.htmlFor = input.id = `reader-${key}`;
    const color = preference(key, defaultColor);
    input.value = /^#[0-9a-f]{6}$/i.test(color) ? color : defaultColor;
    const preview = add(field, 'span', sample);
    preview.className = 'color-preview';
    preview.setAttribute('aria-hidden', 'true');
    input.addEventListener('input', applyHighlightColors);
    input.addEventListener('change', () => {
      applyHighlightColors();
      persistSetting(key, input.value);
    });
    return [input, preview];
  }
  const [sentenceColor, sentencePreview] = colorField('当前句背景色', '整句预览', 'sentenceBackground', SENTENCE_COLOR);
  const [wordColor, wordPreview] = colorField('当前词背景色', '词语预览', 'wordBackground', WORD_COLOR);
  const resetColors = button(highlightSettings, '恢复默认颜色', () => {
    sentenceColor.value = SENTENCE_COLOR;
    wordColor.value = WORD_COLOR;
    applyHighlightColors();
    const sentenceSaved = savePreference('sentenceBackground', SENTENCE_COLOR);
    const wordSaved = savePreference('wordBackground', WORD_COLOR);
    reportSettingSave(sentenceSaved && wordSaved);
  });
  resetColors.className = 'quiet reset-colors';
  applyHighlightColors();
  if (!highlights) {
    highlightSettings.parentElement.tabIndex = 0;
    for (const control of [highlightMode, sentenceColor, wordColor, resetColors]) control.disabled = true;
    add(highlightSettings, 'p', '此浏览器不支持原文高亮，朗读和滚动仍可使用。').className = 'help';
  }

  const scrollSettings = settingsPage('scroll', '跟随滚动');
  const followMode = selectField(scrollSettings, '滚动方式', FOLLOW_KEY, [
    ['center', '始终居中'], ['edge', '快出屏时才滚动'], ['off', '不跟随'],
  ], preference('followScroll', true) ? 'center' : 'off');
  const manualFollow = toggleField(scrollSettings, '手动滚动时暂停跟随', 'manualFollow',
    '语音和高亮继续。点「回到朗读处」恢复跟随。', false, refreshFollowMode);
  followMode.addEventListener('change', () => {
    persistSetting(FOLLOW_KEY, followMode.value);
    refreshFollowMode();
  });

  function refreshFollowMode() {
    manualFollow.disabled = followMode.value === 'off';
    if (!session) return;
    if (manualFollow.disabled || !manualFollow.checked) session.followPaused = false;
    updateReturnButton();
    followReading(session);
  }

  const quickSettings = settingsPage('quick', '快速朗读');
  const quickScope = selectField(quickSettings, '快速朗读范围', 'quickScope', [
    ['onward', '从选区开头往下读'], ['selection', '只读选中文字'],
  ], 'onward');
  quickScope.addEventListener('change', () => {
    persistSetting('quickScope', quickScope.value);
    updateShortcutHints();
  });
  const selectionPopup = toggleField(quickSettings, '划词按钮', 'selectionPopup',
    '选中文字后，在旁边显示「开始朗读」。', true, () => { if (!selectionPopup.checked) hideSelectionAction(); });
  /** Shortcut settings share the existing settings navigation and save indicator. */
  const shortcutSettings = settingsPage('shortcuts', '快捷键');
  /** Active bindings; the old per-action enable preferences are kept separately. */
  let shortcutKeys = preference('shortcutKeys', DEFAULT_KEYS);
  /** Recording instructions shared by the two native buttons. */
  const shortcutHelp = add(shortcutSettings, 'p', '点击当前按键后按下新组合。支持字母、数字、空格和 F1–F12，可搭配修饰键。Esc 取消。');
  shortcutHelp.className = 'help';
  shortcutHelp.id = 'reader-shortcut-help';

  /** Convert a supported physical key and its modifiers to one canonical shortcut. */
  function shortcutFromEvent(event) {
    /** Unmodified base key, independent of Shift and Option character output. */
    const key = event.code.replace(/^(?:Key|Digit)/, '');
    if (!/^(?:[A-Z0-9]|Space|F(?:[1-9]|1[0-2]))$/.test(key)) return '';
    return (event.ctrlKey ? 'Control+' : '') + (event.altKey ? 'Alt+' : '')
      + (event.shiftKey ? 'Shift+' : '') + (event.metaKey ? 'Meta+' : '') + key;
  }

  /** Add an enable switch and a focus-scoped recorder for one reading action. */
  function shortcutField(action, title, description, enabledKey) {
    /** Keep earlier versions' on/off settings. */
    const enabled = toggleField(shortcutSettings, title, enabledKey, description, true, updateShortcutHints);
    /** Recording never continues after focus leaves the control. */
    let listening = false;
    /** Native button so Tab, Enter and Space can reach and activate the recorder. */
    const record = button(shortcutSettings, '', () => {
      listening = true;
      record.textContent = '请按下新组合（Esc 取消）';
    });
    record.setAttribute('aria-describedby', shortcutHelp.id);
    /** Show the committed binding after a save, cancel or reset. */
    function refresh() {
      listening = false;
      record.textContent = `更改${title}：${shortcutKeys[action]}`;
    }
    record.addEventListener('blur', refresh);
    record.addEventListener('keydown', event => {
      if (!listening || !event.isTrusted || event.isComposing || event.key === 'Tab') return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') return refresh();
      if (event.repeat || ['Shift', 'Alt', 'Control', 'Meta'].includes(event.key)) return;
      /** Proposed assignment; do not replace either existing binding on conflict. */
      const next = shortcutFromEvent(event);
      if (!next || next === shortcutKeys[action === 'start' ? 'playback' : 'start']) {
        settingsNote.textContent = next ? '另一操作已使用这个组合，请换一组。' : '不支持这个键，请换一组。';
        return;
      }
      shortcutKeys = { ...shortcutKeys, [action]: next };
      persistSetting('shortcutKeys', shortcutKeys);
      refresh();
      updateShortcutHints();
    });
    refresh();
    return { enabled, refresh };
  }

  /** Start reading using the configured quick-reading range. */
  const startShortcut = shortcutField('start', '快速起读', '按「快速朗读」中设置的范围朗读当前选区。', 'startShortcut');
  /** Read onward from a selection, or control playback when no text is selected. */
  const playbackShortcut = shortcutField('playback', '起读、暂停与继续', '有选区时从选区开头往下读；无选区时暂停或继续。', 'spaceShortcut');
  button(shortcutSettings, '恢复默认按键', () => {
    shortcutKeys = DEFAULT_KEYS;
    persistSetting('shortcutKeys', shortcutKeys);
    startShortcut.refresh();
    playbackShortcut.refresh();
    updateShortcutHints();
  });

  function updateShortcutHints() {
    fromSelection.removeAttribute('aria-keyshortcuts');
    selection.removeAttribute('aria-keyshortcuts');
    if (supported && startShortcut.enabled.checked) {
      (quickScope.value === 'onward' ? fromSelection : selection).setAttribute('aria-keyshortcuts', shortcutKeys.start);
    }
    if (supported && playbackShortcut.enabled.checked) {
      fromSelection.setAttribute('aria-keyshortcuts', [fromSelection.getAttribute('aria-keyshortcuts'), shortcutKeys.playback].filter(Boolean).join(' '));
      pause.setAttribute('aria-keyshortcuts', shortcutKeys.playback);
    }
    else pause.removeAttribute('aria-keyshortcuts');
  }

  const settingsFooter = add(settings, 'form');
  settingsFooter.id = 'reader-settings-close';
  settingsFooter.method = 'dialog';
  settingsFooter.className = 'settings-footer';
  const settingsNote = add(settingsFooter, 'p', '更改自动保存。');
  settingsNote.className = 'settings-note';
  settingsNote.setAttribute('role', 'status');
  const doneSettings = add(settingsFooter, 'button', '完成');
  doneSettings.type = 'submit';
  doneSettings.className = 'primary';

  function reportSettingSave(saved) {
    settingsNote.textContent = saved ? '已保存。' : '本页已应用，但未能保存到油猴。';
  }

  function persistSetting(key, value) {
    reportSettingSave(savePreference(key, value));
  }

  if (browserSpeech) synth.addEventListener('voiceschanged', () => { if (settings.open || session) refreshVoices(); });

  // Pointer focus can clear the document selection, particularly on touch screens.
  for (const element of [trigger, fromSelection, selection]) {
    element.addEventListener('pointerdown', () => { savedSelection = selectedRange() || savedSelection; });
  }
  document.addEventListener('pointerdown', event => {
    if (event.isPrimary && event.button === 0) selectionPointer = event.pointerId;
    if (event.target !== host) {
      savedSelection = null;
      hideSelectionAction();
    }
  }, { capture: true, passive: true });

  function releaseSelectionPointer(event) {
    if (event.pointerId !== selectionPointer) return;
    selectionPointer = null;
    queueSelectionAction();
  }

  if (supported) {
    document.addEventListener('selectionchange', queueSelectionAction);
    window.addEventListener('pointerup', releaseSelectionPointer, true);
    window.addEventListener('pointercancel', releaseSelectionPointer, true);
    const reposition = () => { if (popupRange) queueSelectionAction(); };
    window.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('scroll', reposition);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('wheel', event => {
      if (event.deltaY && !event.ctrlKey) pauseFollowing(event);
    }, { passive: true });
    window.addEventListener('touchmove', event => {
      if (event.touches.length === 1) pauseFollowing(event);
    }, { passive: true });
  }

  if (supported) window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && popupRange) hideSelectionAction();
    if (!event.isTrusted || event.defaultPrevented || event.isComposing || settings.open) return;
    /** Use exactly the combination shown in settings, including every modifier. */
    const key = shortcutFromEvent(event);
    /** Playback and quick start bindings cannot overlap. */
    const playback = key === shortcutKeys.playback && playbackShortcut.enabled.checked;
    if (!playback && (key !== shortcutKeys.start || !startShortcut.enabled.checked || event.repeat)) return;
    const path = event.composedPath();
    if (document.designMode === 'on' || path.some(isEditable)) return;
    if (path.some(node => node instanceof Element && node !== pause && node.matches('button,a[href],summary,audio[controls],video[controls],'
      + '[role~="button"],[role~="checkbox"],[role~="switch"],[role~="radio"],[role~="menuitem"],[role~="tab"],[role~="option"],[role~="slider"]'))) return;
    if (playback) {
      if (path.includes(pause)) {
        if (key === 'Space') return; // Let the native pause button handle Space.
        event.preventDefault();
        if (!event.repeat) togglePlayback();
        return;
      }
      /** 当前网页选区；快捷键不使用上一次保存的选区。 */
      const range = selectedRange();
      if (range && !event.repeat) {
        if (playSelection(event, true, range)) event.preventDefault();
      } else if (session) {
        event.preventDefault();
        if (!event.repeat) togglePlayback();
      }
    } else {
      const range = selectedRange();
      if (range && playSelection(event, quickScope.value === 'onward', range)) event.preventDefault();
    }
  });

  function refreshFragment() {
    fragment.hidden = !fragmentTarget();
  }

  window.addEventListener('hashchange', () => { if (!panel.hidden) refreshFragment(); });
  window.addEventListener('pagehide', () => { if (session) finish('已停止。', true); });
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      trigger.click();
      trigger.focus();
    }
  });

  playbackControls();
  refreshFollowMode();
  updateShortcutHints();
  for (const control of [fromSelection, selection, article, fragment, settingsButton]) control.disabled = !supported;
  status(supported ? '选择朗读范围，或在网页上选中文字。' : '此浏览器不支持网页朗读。');
  document.documentElement.append(host);
})();
