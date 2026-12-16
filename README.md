# YouTube → MP3 e MP4 (extensão Chrome/Edge MV3)

Salva o vídeo com som em MP4 ou extrai o áudio em MP3. Todo o processamento ocorre no navegador.

## Instalação

1. Abra `chrome://extensions` (ou `edge://extensions`).
2. Ative o **Modo do desenvolvedor**.
3. Clique em **Carregar sem compactação** e selecione a pasta `Extensao-videos`.
4. A extensão aparecerá com o nome "YouTube → MP3 e MP4".

> A extensão pesa ~30 MB por conta do `@ffmpeg/core` (wasm).

## Uso

### Vídeo único
1. Abra uma página `youtube.com/watch?v=...`.
2. Clique no ícone da extensão.
3. Em **Formato**, escolha **Vídeo com som (MP4)** ou mantenha **Áudio (MP3)**. A qualidade em kbps só se aplica ao MP3.
4. Clique em **Baixar vídeo MP4** ou **Baixar MP3**. O arquivo será salvo em Downloads.

O modo MP4 seleciona a maior resolução H.264 compatível até 1080p entre os formatos disponíveis no cliente usado. Se o vídeo já inclui som, o arquivo é salvo diretamente. Se as faixas vêm separadas, o FFmpeg junta imagem e áudio sem recodificar. Se não houver uma combinação compatível, a extensão mostra um erro.

### Se o YouTube recusar o download com HTTP 403

Para vídeos que você tem autorização para gravar, abra a página do vídeo individual e aguarde o início da reprodução. Em **Áudio (MP3)**, escolha **Gravar reprodução em MP3**. A extensão volta ao início e grava apenas a faixa de áudio do player em tempo real. Não usa o microfone. O popup pode ser fechado, mas deixe a aba aberta e o vídeo tocando em velocidade normal até o fim. Para descartar a gravação, abra o popup e clique em **Cancelar gravação**.

Essa opção depende do suporte do navegador a `captureStream` e `MediaRecorder`. A gravação passa por Opus antes da conversão para MP3, o que pode reduzir a fidelidade. A opção não se aplica a transmissões ao vivo, conteúdo protegido, MP4 ou processamento automático de playlists. Mudanças de vídeo, anúncios, saltos e mudanças de velocidade podem interromper a gravação.

### Playlist
1. Abra `youtube.com/playlist?list=...`.
2. Marque/desmarque os vídeos, use **Selecionar tudo**, **Inverter** ou filtre por duração.
3. Escolha o formato e clique em **Baixar selecionados**. A fila usa o mesmo formato para todos os itens selecionados.

### Opções
- Qualidade padrão
- Template do nome (`${artist}`, `${title}`, `${album}`)
- Gravar ID3 tags (título/autor)
- Embutir capa (thumbnail como APIC)

## Qualidades x realidade

| Valor  | bitrate alvo | YouTube provê |
|--------|--------------|---------------|
| 128k   | 128000       | m4a ~128k (itag 140) |
| 192k   | 192000       | opus ~160k (itag 251) |
| 256k   | 256000       | opus ~256k (itag 256, vídeos específicos) |
| 320k   | 320000       | opus upscaled — sem ganho real de qualidade |

O YouTube **não serve áudio >160k AAC** em geral; 256k/320k só fazem upscale no encoder LAME.

## Fluxo do download

1. O popup solicita o download ao service worker. A fila e o progresso ficam em chrome.storage.session.
2. O script da aba usa youtubei.js para consultar os formatos com URL direta, sem carregar o código do player. Mantenha a aba aberta até a conclusão.
3. O download usa primeiro o cliente VISIONOS. O documento offscreen baixa as faixas de googlevideo.com em intervalos de até 8 MiB, validando a sequência e o tamanho. Se o link direto falhar e houver uma lista HLS compatível, a extensão baixa os segmentos em lotes de três e mantém a ordem original. Se necessário, tenta os clientes ANDROID_VR, IOS e ANDROID. O vídeo pode ficar pausado.
4. O documento offscreen prepara um arquivo por vez e cria uma URL local. O service worker salva o arquivo com chrome.downloads e libera essa URL.
5. Se um vídeo falhar, a playlist registra o erro e segue para o próximo item.

## Atualização e testes

Após atualizar os arquivos, clique em **Recarregar** na extensão em chrome://extensions ou edge://extensions e atualize a aba do YouTube.

Para executar os testes locais de transferência sem acessar o YouTube, use Node.js 20 ou superior e rode `node --test tests/download.test.cjs`.

## Build das libs (já feita, mas documentada)

As libs reais já estão incluídas. Para regenerar caso queira atualizar:

```powershell
# Em um diretório separado
npm install @ffmpeg/ffmpeg @ffmpeg/core youtubei.js esbuild

# youtubei.js → bundle UMD expondo window.Youtubei
node node_modules/esbuild/bin/esbuild entry-youtubei.mjs --bundle --format=iife --global-name=Youtubei --platform=browser --target=es2020 --outfile=youtubei.min.js --minify
# entry-youtubei.mjs: import * as Y from 'youtubei.js'; self.Youtubei = Y; self.youtubei = Y; export default Y;

# @ffmpeg/ffmpeg → bundle ESM expondo FFmpeg
node node_modules/esbuild/bin/esbuild entry-ffmpeg.mjs --bundle --format=esm --platform=browser --target=es2020 --outfile=ffmpeg-esm.js
# entry-ffmpeg.mjs: import { FFmpeg } from '@ffmpeg/ffmpeg'; self.FFmpegWASM = FFmpeg; export { FFmpeg };

# Preserve a criação do Worker clássico para classWorkerURL em ffmpeg-esm.js, pois o core UMD exige importScripts().
# @ffmpeg/ffmpeg worker (ESM) — ebuild bundle do worker.js
node node_modules/esbuild/bin/esbuild node_modules/@ffmpeg/ffmpeg/dist/esm/worker.js --bundle --format=esm --platform=browser --target=es2020 --outfile=worker.js

# Copiar para lib/
#   lib/youtubei.min.js
#   lib/ffmpeg/ffmpeg-esm.js
#   lib/ffmpeg/worker.js
#   lib/ffmpeg/core/ffmpeg-core.js  (de @ffmpeg/core/dist/umd/ffmpeg-core.js)
#   lib/ffmpeg/core/ffmpeg-core.wasm (de @ffmpeg/core/dist/umd/ffmpeg-core.wasm)
```

## Avisos legais

- Distribuição **fora da Chrome Web Store** — a política do Chrome proíbe extensões que contornam controles de acesso; downloads de conteúdo do YouTube são sistematicamente removidos da loja. Use por **load unpacked** em `chrome://extensions` ou distribua como `.crx` assinado em site próprio.
- Esta extensão é para **uso pessoal**. Redistribuir publicamente pode violar os Termos de Serviço do YouTube.
- Pode quebrar quando o YouTube altera a API interna (`youtubei/v1/player`); mantenha `youtubei.js` atualizado (execute o build acima periodicamente).

## Limitações conhecidas

- Offscreen document executa **1 conversão por vez**; transferências simultâneas são isoladas e aguardam a fila do FFmpeg.
- As faixas e o arquivo final ficam em memória. Vídeos longos ou em alta resolução podem exceder a memória disponível.
- Vídeos com restrição de idade provavelmente falham (exige login + cliente Web autenticado).
