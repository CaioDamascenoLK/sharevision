# ShareVision

**Manda a tela e o som do PC pra uma TV Android pelo Wi-Fi.** Sem Chromecast, sem Miracast que funciona quando quer, sem cabo.

🇺🇸 [Read in English](README.md)

![App do PC](docs/pc.png)

## O que faz

- **Modo Jogo nativo** (Windows): a tela é capturada direto da placa de vídeo e codificada em H.264 pelo encoder dela (NVENC, AMF ou Quick Sync), e a TV decodifica no chip de vídeo em modo baixa latência, desenhando direto na tela, sem navegador no meio. O FFmpeg é baixado sozinho na primeira vez (~100 MB). O modo **Compatível** (WebRTC) continua lá pra transmitir janelas.

- **Acha as TVs sozinho**: abra o ShareVision na TV e ela aparece no PC
- **Tela inteira ou só uma janela**, dá pra trocar no meio da transmissão
- **Som do PC na TV**, com opção de deixar o PC mudo
- **Atraso baixo**: WebRTC com H.264 codificado pela placa de vídeo e decodificado pelo chip da TV. O app do PC mostra o atraso estimado ao vivo.
- **Modo Jogo**: 1080p60 ajustado pro menor atraso. A TV entra no modo jogo dela (ALLM), o Wi-Fi da TV sai da economia de energia e a imagem nunca espera o som pra sincronizar.
- **Qualidades**: Fluido (1080p60), Nítido (até 1440p pra texto), Leve (720p pra Wi-Fi fraco), Máximo (até 4K60)
- **Controles pareados na TV viram controle de Xbox no PC** (até 4, com vibração), então funciona em qualquer jogo. Precisa do driver ViGEmBus uma vez só; o app oferece a instalação.
- **Controle remoto da TV vira mouse**: setinhas mexem (acelerando), OK clica, segurar OK é o botão direito, play/pause controla a música
- **Reconecta sozinho** se a TV cair
- **Os dois apps se atualizam sozinhos** pelo GitHub Releases

![App da TV](docs/tv.png)

## Instalar

**PC (Windows):** baixe o `ShareVision-Setup-x.y.z.exe` em [Releases](https://github.com/CaioDamascenoLK/sharevision/releases). Se o Windows disser "O Windows protegeu o computador" (o app não tem assinatura paga): **Mais informações → Executar assim mesmo**.

**TV (Android TV / Google TV):** instale o app **Downloader** pela Play Store, permita que ele instale apps desconhecidos e abra este endereço:

```
github.com/CaioDamascenoLK/sharevision/releases/latest/download/ShareVision-TV.apk
```

Depois disso, **atualize a TV pelo PC**: quando o app da TV estiver mais velho que o do PC, aparece o botão **Atualizar a TV** no card dela. A TV baixa a versão nova sozinha; no Android 12 ou mais novo, as próximas atualizações instalam sem perguntar nada. (Apertar OK no aviso de versão nova na TV também funciona.)

Pra ficar liso: PC no cabo ou no Wi-Fi 5 GHz, TV no 5 GHz.

**Pra jogar:** use a qualidade **Jogo**, deixe o jogo em **tela cheia sem bordas** (borderless; tela cheia exclusiva às vezes aparece preta na captura) e pareie o controle na TV (ou ligue no PC, tanto faz).

## No controle da TV

- **Setinhas / OK**: mouse e clique (segurar OK = botão direito)
- **Play/pause, próxima, anterior**: teclas de mídia no PC
- **Canal + / -**: rodinha do mouse
- **Menu ou Info**: painel de latência
- **Voltar duas vezes**: para a transmissão

## Como funciona

**Modo Jogo nativo:** o FFmpeg captura com `ddagrab` (Desktop Duplication) e codifica no encoder da placa com preset de latência mínima (sem B-frames, CBR com buffer de ~2 quadros). A saída é FLV porque cada tag é exatamente um quadro: o PC manda cada quadro pra TV (TCP, porta 47813) assim que ele sai do encoder. Na TV, o `MediaCodec` roda com `KEY_LOW_LATENCY` e as chaves de baixa latência de cada fabricante de chip, desenhando numa `SurfaceView` embaixo da página. Controle, mouse e vibração vão pela conexão de controle (TCP 47812), direto entre o Android e o ajudante do Windows.

**Modo compatível:**

1. **Achar TVs:** o PC manda `{"t":"find"}` em broadcast UDP na porta 47810 e cada TV responde com nome, versão e tamanho da tela. Só o PC pergunta, então o Windows não pede liberação de firewall.
2. **Sinalização:** o PC abre uma conexão TCP com a TV (porta 47812) e os dois trocam linhas JSON (offer, answer, ICE). Quem é servidor é a TV, de novo pra não esbarrar no firewall do PC.
3. **Vídeo e som:** WebRTC direto entre os dois. O PC prefere H.264 e já começa com bitrate alto. A TV pede espera zero no buffer e som Opus estéreo. O receptor é uma página web dentro de uma casquinha nativa com WebView (`android/app/src/main/assets`).

A chave de assinatura `.jks` está no repo de propósito, pro GitHub Actions assinar toda versão com a mesma chave (o Android recusa atualização assinada com outra).

## Próximos passos

- **v0.3**: TV como segundo monitor (estender, não espelhar) e botão no DeckFriend
