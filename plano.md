# Plano Executivo — Extensão Chrome "YouTube → MP3"

## Resumo

Extensão Manifest V3 que baixa vídeos do YouTube e os converte para MP3 inteiramente no cliente (sem backend). Conversão via `ffmpeg.wasm` rodando em offscreen document. Suporta vídeo individual e playlist com seleção manual dos itens.

## Decisões confirmadas

| Item | Decisão |
|------|---------|
| Backend | Nenhum — extensão pura |
| Conversão MP3 | `ffmpeg.wasm` no offscreen document |
| Extração de stream | `youtubei.js` (akira/YouTube.js) no content-script |
| Build do ffmpeg.wasm | Build pública `@ffmpeg/core` (~27MB) |
| Paralelismo da fila | Sequencial (1 por vez) |
| Metadados | Gravar ID3 tags (título, autor, capa) |
| Distribuição | Fora da Chrome Web Store (load unpacked / modo dev) |

## Arquitetura (3 contextos MV3)

```
popup.js  ──msg──►  service worker (sw.js)
                        │
                        ├──► content-script ─► youtubei.js ─► stream URL assinado
                        │       └──► fetch() do áudio (mesma origem, sem CORS)
                        │
                        └──► offscreen document
                                └──► ffmpeg.wasm
                                     webm/opus/m4a → MP3 128k + ID3
                                     └──► chrome.downloads.download()
```

**Por que 3 contextos:** o service worker (MV3) não tem acesso DOM nem WebAssembly; o content-script não pode rodar WASM pesado nem chamar `chrome.downloads`; o offscreen document é o único lugar em MV3 onde se pode instanciar o `ffmpeg.wasm` com I/O DOM.

## Estrutura de arquivos

```
yt-mp3-ext/
├─ manifest.json
├─ popup/
│   ├─ popup.html
│   ├─ popup.js
│   └─ popup.css
├─ background/
│   ├─ sw.js                  # service worker (orquestração, fila, storage)
│   ├─ offscreen.html
│   └─ offscreen.js           # instancia ffmpeg.wasm, recebe áudio, devolve mp3
├─ content/
│   └─ content.js             # usa youtubei.js para resolver streams
├─ lib/
│   ├─ youtubei.min.js        # YouTube.js intra-página
│   └─ ffmpeg/
│       ├─ ffmpeg-core.js
│       └─ core/              # wasm + worker
├─ options/
│   ├─ options.html
│   └─ options.js              # qualidade padrão, paralelismo, pasta destino
└─ icons/
    ├─ 16.png
    ├─ 48.png
    └─ 128.png
```

## manifest.json (essencial)

```json
{
  "manifest_version": 3,
  "name": "YouTube → MP3",
  "version": "0.1.0",
  "permissions": ["downloads", "storage", "tabs", "scripting", "offscreen", "declarativeNetRequest"],
  "host_permissions": ["*://*.youtube.com/*", "*://*.googlevideo.com/*"],
  "background": {
    "service_worker": "background/sw.js",
    "type": "module"
  },
  "action": { "default_popup": "popup/popup.html" },
  "content_scripts": [
    {
      "matches": ["*://*.youtube.com/watch*", "*://*.youtube.com/playlist*"],
      "js": ["lib/youtubei.min.js", "content/content.js"],
      "run_at": "document_idle"
    }
  ],
  "web_accessible_resources": [
    { "resources": ["lib/ffmpeg/*"], "matches": ["<all_urls>"] }
  ]
}
```

Permissões:
- `downloads` — salvar o MP3 final
- `storage` — persistir qualidade padrão e fila
- `tabs` — localizar aba ativa do YouTube e injetar mensagens
- `scripting` — `chrome.scripting.executeScript` (fallback)
- `offscreen` — criar o offscreen document para o ffmpeg.wasm
- `declarativeNetRequest` — necessário caso seja preciso relaxar cabeçalhos em `googlevideo.com`

## Fluxo — vídeo único

1. Popup detecta aba YouTube ativa (`tabs.query`) → mostra botão **Baixar MP3 (128k)** + dropdown de qualidade (128 / 192 / 256 / 320).
2. SW envia `resolve_audio` ao content-script da aba via `tabs.sendMessage`.
3. content-script via `youtubei.js` → `Innertube.getInfo(videoId)` → lê `streaming_data.adaptive_formats` → escolhe o formato de áudio com `bitrate` mais próximo da qualidade pedida (formats típicos do YouTube: `251`=opus 160k, `140`=m4a 128k, `250`=opus 70k, `256`=opus 256k).
4. content-script `fetch()` do URL assinado em chunks via `ReadableStream` → repassa cada chunk ao SW via `runtime.sendMessage`.
5. SW roteia os bytes ao **offscreen document** (criado via `chrome.offscreen.createDocument`) que executa:
   ```
   ffmpeg -i pipe:0 -c:a libmp3lame -b:a 128k \
          -metadata title="..." -metadata artist="..." \
          -i capa.jpg -map 0:a -map 1:v -metadata:s:v title="APIC" \
          -f mp3 pipe:1
   ```
6. Offscreen devolve o `Uint8Array` ao SW.
7. SW cria `Blob` → `URL.createObjectURL` → `chrome.downloads.download({url, filename: '${artist} - ${title}.mp3', saveAs: false})`.

## Fluxo — playlist (com seleção manual)

1. Em `youtube.com/playlist?list=...` o popup detecta via `tabs.query` e aciona `Innertube.getPlaylist(playlistId)` no content-script.
2. UI do popup lista: `[checkbox] thumb | título | duração`.
3. Botões de manipulação: **Selecionar tudo / Inverter / Filtrar por duração** (min/max).
4. Confirma → SW constrói fila em `chrome.storage.session` com itens marcados.
5. Processa **1 de cada vez** (status por vídeo: `queued → downloading → converting → done | error`).
6. Progresso agregado no popup: barra overall % + linha do vídeo corrente + lista dos vídeos com estado.

## Fluxo — qualidades suportadas

Dropdown do popup:

| Valor | bitrate alvo (ffmpeg `-b:a`) | bitrate origem provável (format YouTube) |
|-------|-----------------------------|-------------------------------------------|
| 128k  (default) | 128000 | `140` m4a ~128k |
| 192k  | 192000 | `251` opus ~160k |
| 256k  | 256000 | `256` mux opus ~256k |
| 320k  | 320000 | `251` opus upscaled (encoder sem ganho real) |

Observação: para 256/320k o encoder lame apenas upscaling — não há ganho de qualidade real porque o YouTube não serve áudio >160k AAC. Manteremos as opções pois usuários pedem, mas documentar o limite.

## Opções (chrome.storage.sync)

- **Qualidade padrão**: `128k` (configurável entre 128/192/256/320)
- **Template de nome**: `${artist} - ${title}.mp3`
- **Gravar ID3 tags**: `true` (toggle)
- **Baixar embeded thumbnail**: `true` (também vira capa ID3)
- **Paralelismo (futuro)**: reservado para upgrade posterior, padrão 1

## Tratamento de erros

| Cenário | Ação |
|---------|------|
| Vídeo privado/restrito idade | Marcar `error` na fila, avançar para o próximo |
| PO Token exigido (`youtubei.js` falha) | Fallback para formato `140` (m4a 128k, normalmente sem PoToken); se ainda falhar, marcar `error` |
| Sessão expirada (token SSE) | Re-autenticar Innertube no content-script e refazer |
| Url de stream expirou (~6h) | Re-resolver URL via `youtubei.js` antes do fetch |
| FFmpeg.wasm OOM | Limitar vídeos longos? Avisar; eventualmente cortar para conseguir continuar |
| Conexão instável durante download | Retry 3x com backoff exponencial |

## Roteiro de implementação (8 passos)

1. **Pasta + `manifest.json`** — estrutura base, host_permissions, service worker declarado.
2. **Popup HTML/CSS mínimo** — dropdown de qualidade + botão Baixar + placeholder da lista de playlist.
3. **Content-script + `youtubei.js` validando resolução de 1 stream de áudio** (prova de conceito isolada via console).
4. **Offscreen document + `@ffmpeg/core` validando `webm → mp3 128k`** no dev console da extensão.
5. **Pipeline vídeo único end-to-end** — popup → SW → content → offscreen → `chrome.downloads.download`.
6. **Detecção de playlist** + UI de seleção + fila em `chrome.storage.session`.
7. **Options page** — qualidade padrão, template de nome, ID3 toggle.
8. **Tratamento de erros, retries, fallback de formato `140`.**

## Considerações técnicas críticas

1. **CORS do `*.googlevideo.com`** — contornado porque o `fetch()` é feito pelo content-script rodando na aba do YouTube (mesma origem), não pelo service worker. Se algum dia a URL não for considerada mesma origem, será preciso `declarativeNetRequest` para relaxar cabeçalhos.
2. **PO Token** — `youtubei.js` (v10+) já lida internamente via WebRTC de visitor data; em ~5% dos vídeos pode falhar — plano B é o formato `140` m4a que na maioria dos casos não exige PoToken.
3. **Tamanho do `@ffmpeg/core`** — ~27MB. Carregado de `web_accessible_resources`. Avaliar posteriormente lazy-load com cache em IndexedDB para deixar a instalação mais leve.
4. **Offscreen document lifecycle** — MV3 permite apenas 1 offscreen por extensão. Reaproveitar a mesma instância durante toda a sessão; não criar/destroir a cada vídeo (custo de ~1s de boot do ffmpeg.wasm).
5. **Service worker vida curta** — SW em MV3 é destruído após 30s de inatividade. Estado da fila deve estar sempre em `chrome.storage.session`, não em memória. Recria a fila ao reiniciar o SW.
6. **Transferência de bytes content→SW** — `chrome.runtime.sendMessage` tem limite de payload. Streamar em chunks (e.g. 64KB cada) e colar no offscreen via `postMessage` em append.

## Avisos para documentar no README

- Distribuição **fora da Chrome Web Store** — a política do Chrome proíbe extensões que fazem bypass de access controls; download de conteúdo do YouTube é sistematicamente removido. Distribuir como `.crx` assinado em site próprio ou por "load unpacked" em `chrome://extensions`.
- Extensão pesa ~27MB pelo `@ffmpeg/core`.
- Pode quebrar quando o YouTube altera a API interna (`youtubei/v1/player`); manter `youtubei.js` atualizado periodicamente.
- Uso pessoal é permitido; redistribuir publicamente exige cautela legal (TOS do YouTube).

## Próximo passo

Sair do modo plano e iniciar pelo **passo 1**: criar a estrutura de pastas e o `manifest.json`.
