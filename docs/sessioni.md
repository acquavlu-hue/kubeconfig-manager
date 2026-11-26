# Terminale, k9s e strumenti gestiti

## Installazione degli strumenti

In **Preferenze → Strumenti gestiti** puoi scaricare kubectl e k9s. `latest` cerca la versione stabile al momento del download; puoi indicare una versione precisa come `v1.35.0`. Dopo l’installazione viene selezionata la nuova versione. Le versioni precedenti restano disponibili nel menu **Versione da usare**.

```sh
kcm tools list
kcm tools latest kubectl
kcm tools install kubectl --tool-version v1.35.0
kcm tools install k9s
kcm tools use kubectl --tool-version v1.35.0
```

I file si trovano in `tools/<strumento>/<versione>/` accanto alle preferenze dell’app. `KCM_TOOLS_DIR` permette di scegliere un’altra directory. L’app usa percorsi assoluti e inserisce le directory selezionate soltanto nel PATH dei processi della sessione; il PATH globale resta invariato. La CLI standalone e il desktop devono usare la stessa directory delle preferenze/strumenti per condividerli.

I download provengono da `dl.k8s.io` per kubectl e dalle release GitHub di `derailed/k9s`. Si verifica il checksum SHA-256 ufficiale prima di installare il file. Un errore elimina i file parziali e lascia invariata la selezione. L’installazione conserva `LICENSE.txt` e `installation.json`, che registra fonte, versione, architettura e hash del binario. L’hash del binario viene verificato nuovamente alla preparazione delle sessioni. Gli aggiornamenti sono manuali e le sessioni già avviate continuano a usare il proprio eseguibile.

Per kubectl scegli una versione entro una minor dal server Kubernetes. In questa prima implementazione la selezione della versione è globale; l’assegnazione automatica per raccolta, la rimozione delle versioni e una configurazione dedicata del proxy restano evoluzioni successive. I download richiedono accesso alle fonti ufficiali; dopo l’installazione gli strumenti sono utilizzabili offline, nei limiti della raggiungibilità del cluster e dell’autenticazione.

## Sessioni nella UI

Seleziona un contesto e scegli **Terminale integrato**, **Apri k9s** o **Comandi rapidi**. Il launcher mostra cliente, contesto e namespace di destinazione. Il namespace scelto vale solo per la nuova sessione.

Ogni scheda riceve una copia temporanea privata con il solo contesto selezionato. Selezionare altri contesti o cambiare pagina lascia le sessioni esistenti al loro contesto iniziale. I file originali e la selezione condivisa di KubeContext restano invariati. Il namespace nell’intestazione indica il valore iniziale: eventuali cambiamenti effettuati dentro shell o k9s non vengono sincronizzati con l’intestazione.

Sono disponibili fino a 12 schede, con un buffer di 5000 righe per terminale. L’output verso il renderer ha una finestra limitata con acknowledgement, così un produttore veloce non accresce indefinitamente la coda IPC. La ricerca agisce sul buffer ancora disponibile. Puoi copiare la selezione e incollare tramite i normali comandi del terminale; sono ammessi al massimo 1 MB per singolo input. `Cmd/Ctrl+K` dentro il terminale viene lasciato alla shell.

Il pulsante di arresto termina il processo; la X termina e chiude la scheda. Le schede concluse mantengono l’output finché non le chiudi. Nascondere la finestra nella tray mantiene le sessioni. Uscire con sessioni attive richiede di scegliere **Termina ed esci** nel dialogo nativo. L’uscita normale elimina i kubeconfig temporanei. Un crash o un arresto forzato dell’app può lasciare file temporanei: trattali come credenziali; il recupero automatico di sessioni dopo un crash non è implementato.

## k9s

L’avvio usa `--kubeconfig`, `--context`, `--namespace` e, per default, `--readonly`. Per usare le operazioni di modifica seleziona **Modalità completa** nel launcher. Configurazione e log k9s sono specifici della sessione.

```sh
kcm k9s prod --folder Acme --namespace payments
kcm k9s prod --folder Acme --full-access
```

`--readonly` è una modalità di k9s; i permessi effettivi sono quelli dell’identità Kubernetes. La shell integrata è una shell operativa con i permessi dell’utente locale e Kubernetes. L’isolamento dei kubeconfig non è un sandbox del sistema né una credenziale Kubernetes di sola lettura.

## Comandi rapidi

Il catalogo usa argomenti strutturati e non interpola comandi in una shell. Supporta elenchi di risorse, describe per nome, eventi, log con container/righe/follow e top per pod o nodi. Non include operazioni di modifica. Ogni esecuzione apre una scheda con destinazione, comando, output ed exit code.

```sh
kcm inspect prod --folder Acme --action resources --resource pods
kcm inspect prod --folder Acme --action describe --resource deployments --name api
kcm inspect prod --folder Acme --action events
kcm inspect prod --folder Acme --action logs --name api-123 --container web --follow --tail 200
kcm inspect prod --folder Acme --action top --resource nodes
```

I comandi CLI ereditano il terminale chiamante e ne restituiscono l’exit code. Come `kcm shell`, `k9s` e `inspect` supportano `--folder`, `--file` e la modalità diretta `--kubeconfig`; le ambiguità fra nomi vengono segnalate.

La prima versione richiede di inserire i nomi delle risorse/pod/container. La selezione guidata tramite interrogazione del cluster è un’evoluzione successiva. `top` richiede le API delle metriche; errori RBAC, API non disponibili e autenticazione sono mostrati nell’output del comando.

I plugin di autenticazione del kubeconfig continuano a usare i percorsi originali e devono essere installati: scaricare kubectl e k9s non installa AWS CLI, gcloud, kubelogin o altri provider. Le preferenze kuberc rimangono abilitate per rispettare le policy sui plugin di autenticazione; per i comandi generati l’app specifica kubeconfig, contesto e namespace esplicitamente.

## Verifica

`npm test` copre download con checksum errato, installazione verificata, manomissione del binario, validazione degli argomenti, isolamento delle sessioni e modalità k9s. `cargo test --manifest-path src-tauri/Cargo.toml --locked` verifica PTY reale, input/output, resize, arresto con output intenso e pulizia dopo errori. Prima dei test Rust esegui `npm run build:desktop` per preparare icone e risorse. Il workflow esegue le verifiche native sui runner macOS ARM/Intel, Windows e Linux prima dei pacchetti di release.
