# Licenze

Il codice di KubeContext usa la licenza MIT. I pacchetti desktop includono il testo della licenza e gli avvisi delle dipendenze nella directory `licenses`, oppure in `Contents/Resources/licenses` su macOS.

- `DEPENDENCIES.json` e `THIRD-PARTY-NOTICES.txt` elencano le dipendenze npm e i testi dei pacchetti distribuiti.
- `RUST-DEPENDENCIES.json` e `RUST-NOTICES.txt` riportano il grafo delle dipendenze Rust per l’architettura del pacchetto. I testi disponibili fuori dai crate provengono dai relativi repository upstream.
- `LICENSE.node.txt` proviene dall’archivio ufficiale Node.js usato per il backend. La preparazione confronta lo SHA-256 dell’archivio con il manifesto della release.
- `sources/` contiene il sorgente originale dei crate MPL-2.0, tra cui `selectors`. GitHub Releases offre anche il relativo archivio come download separato. [MPL 2.0](https://www.mozilla.org/MPL/2.0/)

Tauri usa WKWebView su macOS, WebView2 su Windows e WebKitGTK su Linux. Il pacchetto contiene il backend Node.js e usa la WebView disponibile sul sistema. [WebView di Tauri](https://v2.tauri.app/reference/webview-versions/)

L’eseguibile Windows collega il loader nativo di Microsoft WebView2. Per la distribuzione del loader si applicano i termini del relativo SDK Microsoft. [Distribuzione di WebView2](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution)

Per rigenerare gli avvisi, esegui `npm ci` e `npm run build:desktop` sulla piattaforma da distribuire. Verifica gli inventari quando cambi i lockfile.

## Terminale e strumenti scaricabili

Il terminale aggiunge xterm.js e gli addon Fit/Search (MIT), e portable-pty (MIT) con le dipendenze Rust registrate nel lockfile. Gli script di inventario devono continuare a verificare anche le dipendenze transitive e includere i relativi testi nelle distribuzioni.

I binari kubectl e k9s non vengono incorporati nei pacchetti desktop: il gestore li scarica su richiesta dalle distribuzioni ufficiali e conserva il testo LICENSE della versione scelta accanto al binario. Fonte, versione e checksum sono registrati in installation.json. Un eventuale futuro mirror o incorporamento dei binari richiederà una verifica specifica degli avvisi e degli obblighi di distribuzione, incluse le loro dipendenze.
