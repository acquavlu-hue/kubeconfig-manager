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

Se la verifica dell’hash fallisce, chiudi le sessioni che usano quella versione, sposta la cartella della versione fuori da `tools/<strumento>/` e installala di nuovo da **Preferenze → Strumenti gestiti**.

## Sessioni nella UI

Seleziona un contesto e scegli **Terminale integrato**, **Apri k9s** o **Comandi rapidi**. Il launcher mostra cliente, contesto e namespace di destinazione. Il namespace scelto vale solo per la nuova sessione.

Ogni scheda riceve una copia temporanea privata con il solo contesto selezionato. Selezionare altri contesti o cambiare pagina lascia le sessioni esistenti al loro contesto iniziale. I file originali e la selezione condivisa di KubeContext restano invariati. Il namespace nell’intestazione indica il valore iniziale: eventuali cambiamenti effettuati dentro shell o k9s non vengono sincronizzati con l’intestazione.

Trascina il bordo superiore del pannello per cambiarne l’altezza. **Massimizza terminale** gli dà tutta la finestra principale. **Stacca in una finestra** apre la stessa sessione in una finestra ridimensionabile. Usa **Riaggancia al pannello** o chiudi la finestra staccata per tornare alla scheda. La X sulla scheda termina la sessione.

Su macOS e Linux, i processi avviati in un gruppo separato in background possono continuare dopo la chiusura della scheda.

Sono disponibili fino a 12 schede, con un buffer di 5000 righe per terminale. La finestra staccata ricostruisce l’output disponibile dal buffer recente che l’app conserva per ogni sessione. Nelle schede shell e comandi rapidi puoi cercare nell’output. Puoi copiare la selezione e incollare tramite i normali comandi del terminale. La coda di input è limitata a 1 MB.

Il pulsante di arresto termina il processo; la X termina e chiude la scheda. Le schede concluse mantengono l’output finché non le chiudi. Nascondere la finestra nella tray mantiene le sessioni. Uscire con sessioni attive richiede di scegliere **Termina ed esci** nel dialogo nativo. L’uscita normale elimina i kubeconfig temporanei. Un crash o un arresto forzato dell’app può lasciare file temporanei: trattali come credenziali; il recupero automatico di sessioni dopo un crash non è implementato.

## k9s

L’avvio usa `--kubeconfig`, `--context`, `--namespace` e, per default, `--readonly`. Per usare le operazioni di modifica seleziona **Modalità completa** nel launcher. Configurazione e log k9s sono specifici della sessione.

La scheda dà il focus a k9s all’apertura. Puoi premere `?` per l’aiuto e `:q` seguito da Invio per uscire. Quando ridimensioni o stacchi la scheda, k9s aggiorna la propria interfaccia alle dimensioni disponibili.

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

## Shell e credenziali per agenti

1. Seleziona un contesto amministrativo e apri **Shell per agenti**.
2. Scegli un namespace esistente e una durata di 15, 30 o 60 minuti. Premi **Crea kubeconfig in sola lettura**.
3. Premi **Apri shell** per usare la credenziale in una scheda dedicata. Per un agente che gira separatamente, usa **Copia percorso** e imposta `KUBECONFIG` al file indicato nell’ambiente del suo processo.
4. Per ritirare l’accesso prima della scadenza, premi **Revoca** dal contesto amministrativo di origine. Puoi scollegare e ricollegare la sua raccolta. Dopo la scadenza, usa la stessa azione per rimuovere le risorse residue.

```sh
kcm agent create --context admin --namespace team --duration 30 --json
kcm agent list --json
kcm agent shell <id>
kcm agent revoke <id> --context admin
```

Puoi selezionare la sorgente amministrativa con `--folder`, `--file` o `--kubeconfig`. L’output JSON contiene ID, percorso e scadenza, utili per un’integrazione automatizzata. Il file è una credenziale e va passato solo all’agente autorizzato.

KubeContext crea un ServiceAccount, un Role e un RoleBinding nel namespace. Il Role consente la lettura delle risorse operative elencate nella policy e dei log dei pod. Non concede accesso a Secret, ConfigMap, RBAC, esecuzione nei pod o port forwarding. Kubernetes può mantenere i permessi standard di discovery e consultazione dei propri privilegi. Il cluster deve usare HTTPS con verifica TLS e supportare TokenRequest e SelfSubjectRulesReview. Il contesto amministrativo deve poter leggere i binding di tutto il cluster e creare o eliminare le risorse necessarie nel namespace.

La verifica rifiuta binding aggiuntivi applicabili ai gruppi dell’identità e controlla i permessi effettivi con il token appena emesso. La scadenza mostrata viene dal server. Il token scade anche se la shell è ancora aperta e la scadenza non elimina le risorse Kubernetes. La revoca rimuove il binding, il ServiceAccount e il Role. Se il server non conferma la rimozione, il profilo resta disponibile per riprovare. Le regole di autorizzazione del cluster possono cambiare dopo la verifica. [RBAC Kubernetes](https://kubernetes.io/docs/reference/access-authn-authz/rbac/) · [Token dei ServiceAccount](https://kubernetes.io/docs/reference/access-authn-authz/service-accounts-admin/)

La shell parte con HOME e kubeconfig temporanei e con un ambiente essenziale. Esegue processi con i permessi dell’utente del sistema operativo. Per un agente non fidato, esegui il processo in un ambiente separato e rendi disponibile solo il kubeconfig dedicato.

## Verifica

`npm test` copre download con checksum errato, installazione verificata, manomissione del binario, validazione degli argomenti, isolamento delle sessioni e modalità k9s. `cargo test --manifest-path src-tauri/Cargo.toml --locked` verifica PTY reale, input/output, resize, arresto con output intenso e pulizia dopo errori. Prima dei test Rust esegui `npm run build:desktop` per preparare icone e risorse. Il workflow esegue le verifiche native sui runner macOS ARM/Intel, Windows e Linux prima dei pacchetti di release.
