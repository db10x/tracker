# tracker
script giornaliero per scaricare i prezzi dei titoli su DB (Supabase)


## Passo 1: Creare il database su Supabase 
Supabase ti offre un database PostgreSQL nel cloud in pochi secondi.
Vai su supabase.com e registrati (puoi usare direttamente il tuo account GitHub).
Clicca su "New Project".
Scegli un nome per il progetto (es. etf-tracker), imposta una password sicura per il database e seleziona una regione vicina (es. Frankfurt o EU West). Clicca su "Create new project" (ci vorrà circa un minuto per l'attivazione).
Una volta dentro la dashboard, vai sull'icona del database (SQL Editor nel menu a sinistra) e clicca su "New Query".
Incolla questo codice SQL per creare la tabella che conterrà i tuoi dati e premi "Run":

```sql
create table instruments (
    ticker text primary key,
    isin text,
    description text,
    tipo text,
    comparto text,
    ticker_yf text,
    ticker_eodhd text,
    isin_stfi text,
    ticker_inv text
);

create table prices (
    id serial primary key,
    date date not null,
    ticker text not null references instruments (ticker),
    price numeric(10, 2) not null,
    created_at timestamp with time zone default timezone('utc'::text, now()) not null,
    unique (date, ticker)
);

create table dividends (
    date date not null,
    ticker text not null references instruments (ticker),
    amount numeric(20, 8) not null check (amount > 0),
    primary key (date, ticker)
);
```

La tabella `instruments` contiene tutte le informazioni dell'anagrafica; `prices.ticker`, `dividends.ticker` e `portfolio_positions.ticker` lo usano come chiave esterna. `dividends.amount` memorizza il dividendo per azione da Yahoo Finance o, per i bond SimpleTools, l'importo lordo per 100 di nominale. L'anagrafica è gestita direttamente in `public.instruments`; gli script leggono ticker e ISIN dal database e non dipendono da `Anagrafica.csv`. Le fonti prezzi sono selezionate in questo ordine: Yahoo Finance (`Ticker_yf`), EODHD (`Ticker_EODHD`) e SimpleTools (`ISIN_stfi`). Yahoo Finance fornisce i dividendi; SimpleTools fornisce le cedole dei bond quando entrambi i ticker sono vuoti.

L'anagrafica iniziale è già stata caricata in `public.instruments`. Per un database nuovo, crea `instruments` con il DDL sopra e inserisci i record direttamente in Supabase. `Anagrafica.csv` non è necessario e può essere eliminato.


Prima di creare i portafogli, crea gli account autorizzati in **Authentication → Users** e annota i rispettivi UUID. Ogni portafoglio deve avere un proprietario Auth. Per aggiungere la gestione dei portafogli, esegui questo SQL nel SQL Editor; su un database che contiene già `instruments` e `prices`, non ricreare le tabelle esistenti:

```sql
create table public.portfolios (
    id integer generated always as identity primary key,
    name text not null unique check (btrim(name) <> ''),
    owner_id uuid not null references auth.users(id) on delete restrict
);

create table public.portfolio_positions (
    portfolio_id integer not null
        references public.portfolios (id) on delete cascade,
    ticker text not null
        references public.instruments (ticker),
    quantity numeric(20, 8) not null check (quantity > 0),
    average_purchase_price numeric(20, 8) check (average_purchase_price > 0),
    primary key (portfolio_id, ticker)
);
```

`portfolios` contiene un record per portafoglio, identificato da un ID intero assegnato automaticamente e associato all'UUID del proprietario in `owner_id`; `portfolio_positions` contiene una riga per ticker e portafoglio, con quantità posseduta e prezzo medio di acquisto. La chiave primaria composta impedisce duplicati dello stesso ticker nel portafoglio. Per aggiungere più titoli dello stesso ticker, aggiorna la quantità e il prezzo medio della riga esistente. `quantity` accetta frazioni di titolo; `average_purchase_price` è facoltativo e deve essere positivo: finché non è valorizzato, la variazione rispetto all'acquisto non viene mostrata. Se usi esclusivamente titoli interi, puoi sostituire `quantity` con `integer`. Le due tabelle non includono date di creazione, non necessarie alla pagina.

Per registrare acquisti, vendite, incassi e movimenti di liquidità, esegui anche questo SQL dopo aver creato `portfolios`, `instruments` e `portfolio_positions`. Ogni movimento è associato a un broker; `source` indica invece come è stato acquisito il dato (ad esempio inserimento manuale o importazione):

```sql
create table public.brokers (
    id integer generated always as identity primary key,
    name text not null unique check (btrim(name) <> '')
);

create table public.portfolio_transactions (
    id bigint generated always as identity primary key,
    portfolio_id integer not null
        references public.portfolios (id),
    broker_id integer not null
        references public.brokers (id),
    ticker text
        references public.instruments (ticker),
    transaction_type text not null check (transaction_type in (
        'BUY', 'SELL', 'DIVIDEND',
            'FEE', 'TAX', 'DEPOSIT', 'WITHDRAWAL',
            'TRANSFER_OUT', 'TRANSFER_IN'
        )),
    transaction_date date not null,
    quantity numeric(20, 8) check (quantity > 0),
    unit_price numeric(20, 8) check (unit_price > 0),
    gross_amount numeric(20, 8) not null check (gross_amount >= 0),
    fees numeric(20, 8) not null default 0 check (fees >= 0),
    taxes numeric(20, 8) not null default 0 check (taxes >= 0),
    net_cash_amount numeric(20, 8),
    import_fingerprint text,
    source text,
    notes text,
    check (
        transaction_type not in (
            'BUY', 'SELL', 'DIVIDEND', 'TRANSFER_OUT', 'TRANSFER_IN'
        )
        or ticker is not null
    ),
    check (
        transaction_type not in ('BUY', 'SELL')
        or (quantity is not null and unit_price is not null)
    ),
    check (
        transaction_type not in ('TRANSFER_OUT', 'TRANSFER_IN')
        or quantity is not null
    ),
    check (
        transaction_type not in ('DEPOSIT', 'WITHDRAWAL')
        or ticker is null
    ),
    check (
        (
            transaction_type in ('TRANSFER_OUT', 'TRANSFER_IN')
            and net_cash_amount is null
        )
        or (
            transaction_type not in ('TRANSFER_OUT', 'TRANSFER_IN')
            and net_cash_amount is not null
        )
    )
);

create index portfolio_transactions_portfolio_date_idx
    on public.portfolio_transactions (portfolio_id, transaction_date);
create index portfolio_transactions_broker_date_idx
    on public.portfolio_transactions (broker_id, transaction_date);
create index portfolio_transactions_ticker_date_idx
    on public.portfolio_transactions (ticker, transaction_date);

alter table public.brokers enable row level security;
alter table public.portfolio_transactions enable row level security;
revoke all privileges on public.brokers, public.portfolio_transactions
    from public, anon, authenticated;
```

`portfolio_transactions.id` è una chiave tecnica generata automaticamente per identificare senza ambiguità ogni riga. `import_fingerprint` contiene l'impronta SHA-256 usata dagli importatori per il riconoscimento delle transazioni già presenti; è nullable per le righe preesistenti e non è una chiave univoca, così da poter rappresentare occorrenze identiche multiple. L'impronta usa ticker, tipo, data, quantità, prezzo unitario, importo lordo, commissioni, imposte e flusso netto; esclude `source` e `notes`. Tutti gli importi sono in euro; `transaction_date` è l'unica data. `external_id` e `created_at` non sono previsti. `ticker` è obbligatorio per acquisti, vendite, dividendi e trasferimenti; il tipo `DIVIDEND` comprende sia i dividendi azionari sia le cedole obbligazionarie, distinguibili tramite `instruments.tipo`. Il ticker può essere nullo per versamenti/prelievi e per commissioni o imposte riferite all'intero conto. `quantity` e `unit_price` sono obbligatori per acquisti e vendite; per i trasferimenti è obbligatoria solo `quantity`. Tutti i valori presenti di quantità e prezzo unitario devono essere positivi. `gross_amount`, `fees` e `taxes` sono valori non negativi; per i trasferimenti gli importatori impostano questi tre campi a zero, mentre `net_cash_amount` deve essere `NULL` per il vincolo DB e perché non c'è un movimento di liquidità. Per gli altri tipi `net_cash_amount` è obbligatorio e indica il movimento netto effettivo, positivo per un accredito sul conto titoli e negativo per un addebito. Commissioni e imposte sono dettagli già inclusi nell'importo netto, non vanno sommate di nuovo.

Per una singola operazione d'acquisto, vendita o dividendo/cedola, registra in `net_cash_amount` l'importo effettivamente addebitato o accreditato, incluse commissioni e ritenute. Versamenti (`DEPOSIT`) sono accrediti al conto e quindi positivi; prelievi (`WITHDRAWAL`) sono addebiti e quindi negativi. Per trasferire titoli tra due broker dello stesso portafoglio, registra due righe con stessa data, ticker e quantità: `TRANSFER_OUT` sul broker di origine e `TRANSFER_IN` su quello di destinazione. Entrambi hanno `net_cash_amount` nullo e non modificano la liquidità; negli importi `gross_amount`, `fees` e `taxes` sono registrati a zero, mentre quantità e, se disponibile, prezzo unitario identificano i titoli trasferiti. Eventuali commissioni di trasferimento vanno registrate separatamente come `FEE`. I tipi sono in maiuscolo come indicato dal vincolo. `source` descrive la provenienza del dato e non il broker: per esempio `import manuale` o `statement_import`. `notes` resta un campo libero modificabile e non viene usato per il riconoscimento delle transazioni. La pagina mostra le transazioni solo agli utenti autenticati autorizzati dal proprietario del portafoglio o dal ruolo Admin. L’importazione web concede agli utenti autenticati solo `INSERT` sui campi dati: la policy RLS verifica che il portafoglio sia visibile all’utente; non sono concessi `UPDATE` o `DELETE`.

Per il TIR del portafoglio, i versamenti e i prelievi vanno interpretati dal punto di vista dell'investitore (versamento negativo, prelievo positivo); la valutazione finale deve includere sia i titoli sia la liquidità residua. Acquisti, vendite, dividendi/cedole, commissioni, imposte e trasferimenti tra broker sono movimenti interni al portafoglio e non vanno conteggiati una seconda volta come flussi esterni. `net_cash_amount` consente di ricostruire la liquidità cumulativa dai movimenti registrati.

Per gli strumenti con `instruments.tipo = 'Bond'`, la pagina calcola il valore di mercato e gli importi di P/L in euro con la formula `prezzo × quantità ÷ 100`, poiché la quotazione è espressa per 100 di valore nominale. Per gli altri strumenti usa `prezzo × quantità`. Ad esempio, un bond quotato 100 con quantità 2000 vale 2000 €.

La tabella delle posizioni può essere filtrata per `Tipo` e `Comparto` anche nella vista compatta, usando i menu allineati a sinistra nella barra (senza il titolo `Posizioni`) e il pulsante `Espandi tabella` a destra; i filtri non aggiungono colonne alla vista compatta. Nella vista espansa le colonne `Tipo` e `Comparto` compaiono dopo `Ticker` e i relativi menu filtro sono nelle intestazioni. I menu sono sincronizzati e consentono di combinare i due criteri; per tornare a tutti i risultati seleziona `Tutti i tipi` e `Tutti i comparti`.

Nella pagina, il menu consente di scegliere solo un portafoglio: all'avvio viene selezionato il primo in ordine alfabetico e vengono caricati solo i suoi prezzi e le sue posizioni. Il menu laterale, comprimibile e con stato memorizzato nel browser, alterna la panoramica con grafico/posizioni e la vista Transazioni, che mostra i movimenti registrati, le quantità nette ricostruite per intermediario da acquisti/vendite/trasferimenti e il cash calcolato dai flussi `net_cash_amount`, dettagliato per intermediario con totale complessivo. Le colonne delle tabelle transazioni e titoli sono ordinabili. Se non ci sono portafogli, la pagina chiede di crearne uno invece di mostrare tutti i ticker.

## Accesso web e sicurezza RLS

`index.html` usa la chiave publishable Supabase, che è pubblica per definizione, e richiede il login email/password con un account creato in **Authentication → Users**. La pagina non offre la registrazione autonoma. Non inserire mai una chiave `service_role` o `DATABASE_URL` nel browser.

Il database usa `portfolios.owner_id` (UUID di `auth.users`) come proprietario; le posizioni e le transazioni ereditano l'accesso dal portafoglio. L'Admin è registrato in `tracker_security.admin_users`; la funzione `tracker_security.is_admin()` è usata dalle policy e la tabella dei ruoli non è leggibile direttamente. Broker, strumenti, prezzi e dividendi sono dati condivisi tra utenti autenticati. `anon` non riceve privilegi sulle tabelle; `authenticated` può inserire prezzi solo per strumenti senza `ticker_yf`, `ticker_eodhd` e `isin_stfi`, e transazioni solo per portafogli visibili tramite la policy RLS dedicata. L'inserimento transazioni è limitato ai campi dati (non `id`) e non concede `UPDATE` o `DELETE`; il campo `created_at` di `prices` resta generato dal database.

### Importazione transazioni dalla pagina web

La pagina **Importa transazioni** è disponibile dopo il login. Il menu portafogli contiene solo quelli visibili all'utente autenticato secondo le policy RLS. Seleziona DEGIRO o Directa per un CSV, Fineco per i due workbook **Movimenti** e **Ordini**, oppure Manuale per il workbook con i fogli `portfolio_transactions` e `Regole_e_Valori`; per il workbook manuale seleziona anche l'intermediario. Puoi scegliere i file o trascinarli nell'area dedicata. Usa il modello dedicato al web [import/import_manuale_web.xlsx](./import/import_manuale_web.xlsx), che non include le colonne `portfolio_id`, `broker_id` e `source`.

**Analizza file** valida e interpreta i movimenti, segnala le righe non classificabili, confronta i risultati con le transazioni già presenti e mostra soltanto le nuove righe. Il confronto usa `import_fingerprint`, impronta dei campi transazionali che esclude `source` e `notes`; le note restano libere e modificabili. Le transazioni `FEE` e `TAX` sono salvate con `gross_amount = 0`; l'importo è riportato rispettivamente in `fees` e `taxes`, anche se il file valorizza il controvalore. Per l'importazione manuale il portafoglio e l'intermediario sono quelli selezionati nella pagina; il parser del browser legge dal workbook i campi da `ticker` a `net_cash_amount` e `notes`, senza `source`, che viene impostato a `import manuale`. Le colonne dell'anteprima sono ordinabili in modo crescente o decrescente. Le segnalazioni sono escluse dall'importazione; controlla la tabella prima di **Conferma importazione**. Non avviene alcuna scrittura prima della conferma. I dati vengono elaborati nel browser e aggiunti con la sessione dell'utente; il database deve avere le policy e i privilegi `INSERT` descritti sopra. Se l'inserimento viene rifiutato, controlla il messaggio Supabase/RLS e applica l'aggiornamento SQL; non inserire `service_role` o `DATABASE_URL` nel browser.

Se `owner_id` non esiste ancora in un database esistente, crea prima gli account Auth e assegna un proprietario a ogni portafoglio prima di renderlo obbligatorio. Esegui una sola volta, sostituendo gli UUID segnaposto in base alla proprietà reale:

```sql
begin;

alter table public.portfolios
    add column owner_id uuid references auth.users(id) on delete restrict;

update public.portfolios as p
set owner_id = owners.owner_id
from (values
    (1, '<UUID_ADMIN>'::uuid),
    (2, '<UUID_UTENTE_B>'::uuid),
    (3, '<UUID_UTENTE_B>'::uuid),
    (4, '<UUID_UTENTE_B>'::uuid)
) as owners(portfolio_id, owner_id)
where p.id = owners.portfolio_id;

do $$
begin
    if exists (select 1 from public.portfolios where owner_id is null) then
        raise exception 'Assegnare un proprietario a ogni portafoglio prima di continuare.';
    end if;
end
$$;

alter table public.portfolios
    alter column owner_id set not null;
create index portfolios_owner_id_idx
    on public.portfolios (owner_id);

commit;
```

Il progetto crea un ruolo Admin separato dai dati di portafoglio. Esegui una sola volta, sostituendo l'UUID segnaposto con quello dell'account Admin:

```sql
begin;

create schema tracker_security;
revoke all on schema tracker_security from public, anon, authenticated;
grant usage on schema tracker_security to authenticated;

create table tracker_security.admin_users (
    user_id uuid primary key references auth.users(id) on delete cascade
);
alter table tracker_security.admin_users enable row level security;
revoke all privileges on table tracker_security.admin_users
    from public, anon, authenticated;
insert into tracker_security.admin_users (user_id)
values ('<UUID_ADMIN>');

create function tracker_security.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
    select exists (
        select 1
        from tracker_security.admin_users as admin_user
        where admin_user.user_id = (select auth.uid())
    );
$function$;
revoke all privileges on function tracker_security.is_admin()
    from public, anon, authenticated;
grant execute on function tracker_security.is_admin() to authenticated;

commit;
```

Abilita RLS e applica le policy. Non creare policy per `anon`; le tabelle condivise sono leggibili solo da utenti autenticati, mentre portafogli, posizioni e transazioni sono filtrati per proprietario o Admin:

```sql
begin;

revoke all privileges on table
    public.brokers, public.dividends, public.instruments,
    public.portfolio_positions, public.portfolio_transactions,
    public.portfolios, public.prices
from public, anon, authenticated;
revoke all privileges on sequence public.prices_id_seq
    from public, anon, authenticated;
revoke all privileges on sequence public.portfolio_transactions_id_seq
    from public, anon, authenticated;
grant usage on schema public to authenticated;

alter table public.brokers enable row level security;
alter table public.dividends enable row level security;
alter table public.instruments enable row level security;
alter table public.portfolio_positions enable row level security;
alter table public.portfolio_transactions enable row level security;
alter table public.portfolios enable row level security;
alter table public.prices enable row level security;

create policy instruments_authenticated_read
    on public.instruments for select to authenticated using (true);
create policy prices_authenticated_read
    on public.prices for select to authenticated using (true);
create policy prices_authenticated_manual_insert
    on public.prices for insert to authenticated
    with check (
        exists (
            select 1 from public.instruments as i
            where i.ticker = prices.ticker
                and nullif(btrim(i.ticker_yf), '') is null
                and nullif(btrim(i.ticker_eodhd), '') is null
                and nullif(btrim(i.isin_stfi), '') is null
        )
    );
create policy dividends_authenticated_read
    on public.dividends for select to authenticated using (true);
create policy brokers_authenticated_read
    on public.brokers for select to authenticated using (true);
create policy portfolios_owner_or_admin_read
    on public.portfolios for select to authenticated
    using (owner_id = (select auth.uid()) or (select tracker_security.is_admin()));
create policy portfolio_positions_visible_portfolio_read
    on public.portfolio_positions for select to authenticated
    using (
        exists (
            select 1 from public.portfolios as p
            where p.id = portfolio_positions.portfolio_id
        )
    );
create policy portfolio_transactions_visible_portfolio_read
    on public.portfolio_transactions for select to authenticated
    using (
        exists (
            select 1 from public.portfolios as p
            where p.id = portfolio_transactions.portfolio_id
        )
    );
create policy portfolio_transactions_authorized_insert
    on public.portfolio_transactions for insert to authenticated
    with check (
        exists (
            select 1 from public.portfolios as p
            where p.id = portfolio_transactions.portfolio_id
        )
    );

grant select on table
    public.brokers, public.dividends, public.instruments,
    public.portfolio_positions, public.portfolio_transactions,
    public.portfolios, public.prices
to authenticated;
grant insert (
    portfolio_id, broker_id, ticker, transaction_type, transaction_date,
    quantity, unit_price, gross_amount, fees, taxes, net_cash_amount,
    import_fingerprint, source, notes
) on table public.portfolio_transactions to authenticated;
grant usage on sequence public.portfolio_transactions_id_seq to authenticated;
grant insert (date, ticker, price) on table public.prices to authenticated;
grant usage on sequence public.prices_id_seq to authenticated;

commit;
```

La policy permette a ogni utente autenticato di inserire prezzi condivisi soltanto per strumenti privi di tutte e tre le sorgenti automatiche. Il client può scrivere solo `date`, `ticker` e `price`: `id` e `created_at` non sono inviabili dall'applicazione e `created_at` usa il default UTC della tabella. La chiave univoca `(date, ticker)` impedisce di inserire due prezzi dello stesso titolo nella stessa data.

Per abilitare l’importazione transazioni web su un database già configurato, esegui una sola volta questo aggiornamento nel **SQL Editor** di Supabase. Non concede modifica o cancellazione e RLS consente l’inserimento solo nei portafogli già visibili all’utente autenticato:

```sql
begin;

alter table public.portfolio_transactions
    add column if not exists import_fingerprint text;

revoke all privileges on table public.portfolio_transactions
    from public, anon, authenticated;
revoke all privileges on sequence public.portfolio_transactions_id_seq
    from public, anon, authenticated;

grant select on table public.portfolio_transactions to authenticated;
grant insert (
    portfolio_id, broker_id, ticker, transaction_type, transaction_date,
    quantity, unit_price, gross_amount, fees, taxes, net_cash_amount,
    import_fingerprint, source, notes
) on table public.portfolio_transactions to authenticated;
grant usage on sequence public.portfolio_transactions_id_seq to authenticated;

drop policy if exists portfolio_transactions_authorized_insert
    on public.portfolio_transactions;
create policy portfolio_transactions_authorized_insert
    on public.portfolio_transactions for insert to authenticated
    with check (
        exists (
            select 1 from public.portfolios as p
            where p.id = portfolio_transactions.portfolio_id
        )
    );

commit;
```

Le righe già presenti possono lasciare `import_fingerprint` a `NULL`: gli importatori ricostruiscono il confronto dai campi della transazione, senza leggere `notes`, finché non incontrano l'impronta salvata.

Non eseguire il blocco se la tabella o la sequenza non esistono ancora. La pagina usa l’account Supabase dell’utente e non richiede chiavi privilegiate; l’analisi confronta le righe con quelle già registrate prima di mostrare l’anteprima.

Se il database è già configurato con le precedenti policy di sola lettura, esegui questo aggiornamento nel **SQL Editor** di Supabase. Non è stato applicato automaticamente al progetto remoto:

```sql
begin;

revoke insert on table public.prices from public, anon, authenticated;
revoke all privileges on sequence public.prices_id_seq
    from public, anon, authenticated;

grant insert (date, ticker, price) on table public.prices to authenticated;
grant usage on sequence public.prices_id_seq to authenticated;

drop policy if exists prices_authenticated_manual_insert on public.prices;
create policy prices_authenticated_manual_insert
    on public.prices for insert to authenticated
    with check (
        exists (
            select 1 from public.instruments as i
            where i.ticker = prices.ticker
                and nullif(btrim(i.ticker_yf), '') is null
                and nullif(btrim(i.ticker_eodhd), '') is null
                and nullif(btrim(i.isin_stfi), '') is null
        )
    );

commit;
```

Le righe di `portfolio_positions` devono riferirsi a ticker già presenti in `instruments`. Dopo l'importazione iniziale, modifica l'anagrafica e i portafogli tramite un ruolo autorizzato, non dalla pagina web. **Panoramica** continua a usare le posizioni e i prezzi medi di `portfolio_positions`. La nuova pagina **Andamento Portafoglio** ricostruisce invece quantità, costi e flussi da `portfolio_transactions`, con costo medio trasferito tra broker quando l'uscita e l'entrata corrispondono per ticker e quantità. Usa il `net_cash_amount` delle transazioni BUY, SELL e DIVIDEND (che comprende già commissioni e imposte); un trasferimento in entrata non abbinabile mantiene visibile la quantità ma non stima costo e TIR. La tabella mostra valore di mercato, incassi e P/L, con filtri per tipo e comparto; in modalità estesa include anche TIR. Il grafico ricostruisce quantità e costo d'acquisto a fine di ogni giorno dalle transazioni registrate fino a quella data; il valore di mercato usa la quotazione disponibile più recente e il costo sale con gli acquisti. La linea tratteggiata del costo è a gradini. I trasferimenti abbinati restano inclusi nell'aggregato del portafoglio tra l'uscita e l'entrata. Il grafico aggrega i ticker selezionati e usa gli incassi effettivi per i marcatori e il total return. Per i Bond il valore di mercato tiene conto del prezzo quotato per 100 di nominale. I prezzi manuali inseriti dalla Panoramica restano salvati in `prices`; i dividendi e le cedole storiche della Panoramica restano distinti dagli incassi effettivamente registrati nelle transazioni.

Nella vista Andamento Portafoglio i ticker si selezionano cliccando il loro nome (senza checkbox); i filtri Tipo e Comparto sono a sinistra, mentre i pulsanti di selezione e di espansione sono allineati a destra sulla stessa riga. I valori finali di mercato e costo sono mostrati nei rispettivi indicatori del grafico. Assi e tooltip seguono il font monospaziato a 9 px della Panoramica; P/L e TIR sono colorati in base al segno.

La modalità `P/L (€)` del grafico mostra il valore di mercato meno il costo d'acquisto su un'unica traccia. Per un intervallo limitato, o dopo zoom/pan, la traccia parte da zero rispetto al P/L della prima data visibile; il tooltip e l'indicatore mostrano gli importi in euro e l'indicatore del costo è nascosto. Nel riepilogo l'indicatore del costo d'acquisto precede quello del valore di mercato/P/L; in modalità normale segue l'indicatore delle cedole/dividendi netti incassati nell'intervallo visibile. Con `Total return` attivo, gli incassi vengono sommati cumulativamente alla traccia del valore di mercato o del P/L e l'indicatore delle cedole è nascosto.

Per il grafico di Andamento Portafoglio, con `Tutto` selezionato l'intervallo parte da 10 giorni prima del primo acquisto registrato nelle transazioni dei ticker selezionati; aggiungendo o rimuovendo ticker, l'inizio viene ricalcolato in base alla selezione. Negli altri intervalli la finestra visibile resta invariata.

Ora recuperiamo le credenziali: premi il tasto Connect nel menu in alto. Nella finestra che si apre a destra seleziona Direct Connection string e come connection method Connection pooler e Type URI. Copia la connection string (sarà simile a postgresql://postgres.wbwwjwfhgvrwtoaitleh:[YOUR-PASSWORD]@aws-0-eu-west-1.pooler.supabase.com:6543/postgres). Conserva questa stringa, ti servirà tra poco.

## Passo 2: Creare il Repository su GitHub
Vai su github.com e crea un New repository.
Dagli un nome (es. etf-tracker).
Impostalo come Private (così i tuoi dati e le configurazioni rimangono riservati).
Spunta la casella "Add a README file" e clicca su "Create repository".

## Passo 3: Scrivere lo Script Python nel Repository
Nel tuo nuovo repository su GitHub, creiamo i file necessari. Puoi farlo direttamente dal browser cliccando su "Add file" > "Create new file".

### 1. Crea il file requirements.txt
Questo file serve a dire a GitHub quali librerie Python installare.
Nome del file: requirements.txt
Contenuto:
Plaintext
yfinance
psycopg2-binary
Clicca su "Commit changes..." in alto a destra.

### 2. Crea il file tracker.py
Questo è lo script che farà tutto il lavoro.
Clicca su "Add file" > "Create new file" e chiamalo tracker.py.
Incolla il codice 

## Passo 4: Configurare il "Segreto" su GitHub (La password del DB)
Nel tuo repository GitHub, vai su Settings (Impostazioni) in alto.
Nel menu a sinistra, espandi Secrets and variables e clicca su Actions.
Clicca sul pulsante verde "New repository secret".
In Name scrivi: DATABASE_URL
In Secret incolla la stringa di connessione a Supabase postgresql://postgres.wbwwjwfhgvrwtoaitleh:[YOUR-PASSWORD]@aws-0-eu-west-1.pooler.supabase.com:6543/postgres (ricordati di sostituire [YOUR-PASSWORD] con la vera password che hai scelto quando hai creato il progetto su Supabase gestendo i caratteri speciali come spiegato di seguito. Ad es. # va sostituito con %23).
Clicca "Add secret".

Attenzione
Special symbols in passwords#
If you use special symbols in your Postgres password, you must remember to [percent-encode](https://en.wikipedia.org/wiki/Percent-encoding) your password later if using the Postgres connection string, for example, postgresql://postgres.projectref:p%3Dword@aws-0-us-east-1.pooler.supabase.com:6543/postgres


Se usi EODHD, crea anche il secret `EODHD_API_TOKEN` e inserisci il token API del tuo account. È necessario solo per le righe con `Ticker_yf` vuoto e `Ticker_EODHD` valorizzato. Se entrambi i ticker sono vuoti, lo script usa SimpleTools: compila `ISIN_stfi` con l'ISIN riconosciuto dal sito.


## Passo 5: Creare l'automazione (GitHub Action)
Ora diciamo a GitHub quando far girare lo script. Il workflow pianifica l'esecuzione ogni giorno alle 18:00 UTC, weekend inclusi, e consente anche l'avvio manuale. Creeremo una cartella e un file di configurazione.
Torna nella pagina principale del tuo repository e clicca su "Add file" > "Create new file".
Come nome del file scrivi esattamente: .github/workflows/tracker.yml (creerà automaticamente la struttura di cartelle).
Incolla il codice YAML
Clicca su "Commit changes...".

## Passo 6: Testiamo se funziona!
Non devi aspettare domani sera per vedere se tutto è configurato correttamente: puoi fare un test manuale immediato.
Nel tuo repository GitHub, clicca sulla tab Actions in alto.
Sulla sinistra vedrai il flusso di lavoro chiamato Daily ETF Tracker. Cliccaci sopra.
Sulla destra, vedrai un pulsante con scritto "Run workflow". Cliccaci e conferma cliccando sul bottone verde.
Dopo qualche secondo, vedrai partire il job. Cliccaci sopra per vedere i log in tempo reale: se vedi il messaggio "Salvato con successo...", significa che l'orologio svizzero del cloud ha fatto il suo dovere! I ticker elaborati provengono da Supabase e lo script si eseguirà ogni giorno alle 18:00 UTC, weekend inclusi.

## Passo 7: Pubblicare la pagina web con GitHub Pages

Il sito pubblica `index.html` e `transaction-import.js`, necessari per la dashboard e l’importazione guidata. La vecchia pagina di prova è conservata nel repository come `index_old.html` e non viene distribuita. Il workflow `.github/workflows/pages.yml` copia entrambi i file nell'artefatto Pages; gli altri file del repository non vengono pubblicati.

1. Prima di pubblicare, controlla che `index.html` non contenga password, credenziali o dati che non vuoi rendere pubblici. La chiave Supabase publishable/anon è destinata all'uso nel browser; la pagina richiede l'accesso con un account autorizzato e le policy RLS limitano le righe per proprietario/Admin. Non inserire mai `DATABASE_URL` o una chiave Supabase `service_role` nella pagina. Il sito è raggiungibile pubblicamente, ma i dati richiedono una sessione autenticata.
2. Apri il repository su GitHub e vai in **Settings** > **Pages**. In **Build and deployment**, imposta **Source** su **GitHub Actions**.
3. Fai commit e push sul branch `main`. Il workflow **Publish Dashboard to GitHub Pages** pubblicherà automaticamente la pagina; puoi anche avviarlo dalla scheda **Actions** con **Run workflow**.
4. Attendi il completamento del workflow. GitHub mostra l'indirizzo del sito nella pagina **Settings** > **Pages**; per un repository di progetto è normalmente `https://<nome-utente>.github.io/<nome-repository>/`.

Dopo ogni modifica a `index.html`, fai commit e push su `main` per aggiornare il sito. `index_old.html` resta nel repository come backup e non viene pubblicato. Se non trovi l'opzione GitHub Pages per il repository privato, controlla le possibilità offerte dal tuo piano GitHub.

## Esecuzione manuale sul PC

Apri PowerShell nella cartella del progetto e installa le dipendenze usando lo stesso interprete Python con cui eseguirai lo script:

```powershell
python -m pip install -r requirements.txt
Copy-Item .env.example .env
notepad .env
python tracker.py
```

Nel file `.env`, sostituisci l'URI di esempio con la connection string del tuo database. Per usare EODHD imposta anche `EODHD_API_TOKEN` con il token del tuo account. Salva `.env` nella cartella del progetto: gli script lo caricano automaticamente e il file è escluso da Git. Non pubblicare né condividere questo file. Se `DATABASE_URL` o `EODHD_API_TOKEN` sono già definite nell'ambiente di Windows, hanno la precedenza sui valori in `.env`. Se `psycopg2` manca, installa le dipendenze con il comando indicato sopra. Gli strumenti vengono letti dalla tabella `public.instruments` di Supabase.

### Importazione movimenti DEGIRO

`import_degiro_account.py` importa `import/Degiro Account.csv` in `public.portfolio_transactions` e associa gli ISIN ai ticker leggendo `public.instruments`. Richiede le tabelle `portfolio_transactions`, `portfolios`, `brokers` e `instruments`, il broker con nome esatto `Degiro` in `public.brokers` e `DATABASE_URL` configurata. Anche l'anteprima legge l'anagrafica da Supabase; per `--apply` la connessione deve inoltre essere autorizzata alla scrittura. Il suo ID viene letto dal database; l'ID del portafoglio resta invece un parametro necessario perché `brokers` non contiene un'associazione a un portafoglio.

Lo script richiede l'ID del portafoglio. La prima esecuzione mostra solo un riepilogo; per esempio, inserisci l'ID corretto e verifica l'anteprima prima di aggiungere `--apply`:

```powershell
$portfolioId = Read-Host "ID del portafoglio"
python import_degiro_account.py --portfolio-id $portfolioId
python import_degiro_account.py --portfolio-id $portfolioId --apply
```

Le commissioni abbinate all'acquisto tramite `ID Ordine` sono incluse nel campo `fees` del BUY e nel relativo `net_cash_amount`; più eseguiti dello stesso ordine sono aggregati. Depositi flatex sono registrati come `DEPOSIT`. Costi di connessione e interessi non nulli sono registrati come `FEE`; `DEGIRO courtesy` è anch'esso un `FEE`, con importo netto positivo per compensare gli addebiti. Le uscite titoli a variazione zero sono registrate come `TRANSFER_OUT`: quantità e prezzo unitario, se presente, sono ricavati dalla descrizione; `gross_amount`, `fees` e `taxes` sono zero e `net_cash_amount` è `NULL` come richiesto dal vincolo del database sui trasferimenti. I cash sweep e le altre righe con variazione zero/vuota sono ignorati. `import_fingerprint` contiene l'impronta SHA-256 dei campi transazionali, escludendo note e numeri di riga, e rende idempotenti le riesecuzioni anche quando vengono aggiunte righe all'inizio del CSV.

Le righe con tipologia non riconosciuta vengono elencate nell'output con numero di riga, data, variazione e descrizione e non vengono importate; le righe valide continuano a essere elaborate. Le righe `CAMBIO DI PRODOTTO` e le variazioni zero/vuote delle tipologie riconosciute sono ignorate senza avviso; lo stesso vale per le righe di trasferimento della liquidità. `import_fingerprint` contiene l'impronta SHA-256 dei campi transazionali, senza note o numeri di riga.

### Importazione movimenti Directa

`import_directa_account.py` importa per impostazione predefinita `import/Directa Movimenti.csv` in `public.portfolio_transactions`, leggendo da `public.instruments` ticker, ISIN e tipo per riconoscere i bond. Il CSV Directa contiene righe informative prima dell'intestazione; lo script individua automaticamente la tabella e usa `Data operazione`. Richiede le stesse tabelle descritte per l'import DEGIRO, il broker con nome esatto `Directa` in `public.brokers` e `DATABASE_URL` configurata. Anche l'anteprima legge l'anagrafica da Supabase; per `--apply` la connessione deve inoltre essere autorizzata alla scrittura.

Esegui prima l'anteprima e verifica il riepilogo; per importare, aggiungi `--apply`:

```powershell
$portfolioId = Read-Host "ID del portafoglio"
python import_directa_account.py --portfolio-id $portfolioId
python import_directa_account.py --portfolio-id $portfolioId --apply
```

Gli acquisti e le commissioni con lo stesso riferimento ordine sono aggregati in un BUY. `Rit.credito disaggio` viene registrato nel campo `taxes` del BUY e sommato al flusso netto con il segno positivo del CSV; `Ratei pass.obb.` e `Rit.ratei pass.obb.` sono esclusi dal BUY e formano una seconda riga `DIVIDEND`, con l'importo del rateo in `gross_amount`, il recupero del rateo in `taxes` e il flusso netto pari alla somma algebrica dei due movimenti. Per i bond, `unit_price` è espresso per 100 di nominale. Ogni coppia `Cedola obb.` / `Rit.cedola obb.` forma una singola riga `DIVIDEND`: `gross_amount` contiene la cedola lorda, `taxes` la ritenuta in valore positivo e `net_cash_amount` la somma algebrica dei due importi del CSV. I conferimenti sono `DEPOSIT`, il bollo è `TAX` e gli interessi passivi sono `FEE`. Le coppie di movimenti `Finanziamento urgente` / `Chiu.finanziamento urgent` sono ignorate. Le tipologie non riconosciute sono elencate e ignorate, mentre valute diverse da EUR interrompono l'importazione. `import_fingerprint` contiene l'impronta SHA-256 dei campi transazionali, senza note o numeri di riga, rendendo idempotenti le riesecuzioni.

### Importazione movimenti Fineco

`import_fineco_account.py` importa per impostazione predefinita `import/Fineco Movimenti.xlsx` e `import/Fineco Ordini.xlsx` in `public.portfolio_transactions`, leggendo da `public.instruments` gli ISIN e i ticker degli ordini. Richiede le stesse tabelle descritte per gli altri importatori, il broker con nome esatto `Fineco` in `public.brokers` e `DATABASE_URL` configurata. Anche l'anteprima legge l'anagrafica da Supabase; per `--apply` la connessione deve inoltre essere autorizzata alla scrittura. Chiudi i due workbook in Excel prima di avviare lo script.

Il collegamento tra movimenti e ordini usa esclusivamente titolo e data valuta; per `transaction_date` viene usata la data operazione dell'ordine. Eseguiti dello stesso titolo e data valuta sono aggregati. Bonifici in entrata/uscita sono registrati come `DEPOSIT`/`WITHDRAWAL`; le imposte di bollo come `TAX`. `Riten.ETF armoniz.Post 44/2014` viene aggiunta alla vendita del giorno quando è stato venduto un solo titolo; se non è possibile attribuirla senza ambiguità, la ritenuta non viene importata e viene segnalata nell'output. Anche ordini o movimenti non riconosciuti, non abbinabili o incoerenti vengono elencati e lasciati fuori, mentre le altre righe valide continuano a essere importate. `import_fingerprint` contiene l'impronta SHA-256 dei campi transazionali e non dipende da note o righe dei due workbook.

Esegui prima l'anteprima e verifica il riepilogo; per importare, aggiungi `--apply`:

```powershell
$portfolioId = Read-Host "ID del portafoglio"
python import_fineco_account.py --portfolio-id $portfolioId
python import_fineco_account.py --portfolio-id $portfolioId --apply
```

Il job giornaliero legge da Yahoo Finance le quotazioni dell'ultimo mese e lo storico dei dividendi per i ticker con `Ticker_yf`; se è vuoto, legge da EODHD tramite `Ticker_EODHD` (serve `EODHD_API_TOKEN`) o, se anche questo è vuoto, da SimpleTools tramite `ISIN_stfi`. Per gli strumenti `Bond` SimpleTools importa anche le cedole del piano del titolo dal 1° gennaio 2022 a oggi, ignorando le date future e normalizzando gli importi per 100 di nominale. Salva ogni seduta recente non ancora presente nel database usando la data effettiva fornita dalla sorgente; questa finestra consente di recuperare anche prezzi aggiornati settimanalmente o pubblicati in ritardo, senza assegnarli al giorno sbagliato. La quotazione odierna, se disponibile, viene aggiornata anche se esiste già; nei giorni senza nuove quotazioni non vengono creati record artificiali. Dividendi Yahoo e cedole SimpleTools sono salvati tramite upsert su `(date, ticker)`, quindi riesecuzioni non creano duplicati.

### Importazione manuale da workbook

Il file [import/import_manuale.xlsx](./import/import_manuale.xlsx) permette di preparare transazioni da inserire manualmente in `public.portfolio_transactions`. Compila il foglio `portfolio_transactions` con le colonne da `portfolio_id` a `net_cash_amount`, seguite da `notes`; gli ID di portafoglio e broker devono esistere già nelle rispettive tabelle. Rimuovi la colonna `source` dal workbook: `import_manuale.py` imposta sempre `source` a `import manuale`; se la colonna è ancora presente in un workbook precedente, il suo valore viene ignorato. Per i tipi `FEE` e `TAX`, l'importatore imposta `gross_amount` a zero e sposta il valore in `fees` o `taxes` quando quel campo è zero. L'impronta viene generata senza usare le note. La riga 2 descrive i campi e non contiene dati da importare. `STATO_VALIDAZIONE`, ultima colonna, contiene una formula che controlla la coerenza con lo schema e le regole illustrate nel foglio `Regole_e_Valori`: prima di importare verifica che mostri `OK` per ogni riga compilata. La formula non viene importata. Chiudi il workbook in Excel prima di avviare lo script. Se cambia la struttura di `public.portfolio_transactions`, aggiorna anche intestazioni e formula nel workbook, le regole e lo script `import_manuale.py`.

Dalla cartella del progetto, esegui prima l'anteprima; solo dopo aver verificato il numero e i tipi di movimenti aggiungi `--apply`:

```powershell
python import_manuale.py
python import_manuale.py --apply
```

Il workbook predefinito è `import/import_manuale.xlsx`; si può specificare un altro percorso con `--workbook`. Senza `--apply` non viene effettuata alcuna scrittura. In fase di importazione lo script rilegge e verifica i dati, controlla che portafogli, broker e ticker esistano nel database, inserisce le righe in un'unica transazione e riconosce le occorrenze già presenti tramite `import_fingerprint`, senza usare `notes`. Per le righe vuote lascia i campi dati (da `portfolio_id` a `notes`) non compilati; lo script ignora la colonna della formula. La variabile `DATABASE_URL` deve essere configurata come descritto nella sezione di esecuzione manuale.

### Backup del database Supabase

Per creare un backup logico del database, installa gli strumenti client PostgreSQL (con `pg_dump` della stessa versione principale del server o più recente). Usa in `DATABASE_URL` una connessione diretta o il pooler in modalità sessione. Se `pg_dump` non è nel `PATH`, puoi indicarne il percorso completo nel file `.env` del progetto:

```dotenv
PG_DUMP_PATH=C:\Program Files\PostgreSQL\17\bin\pg_dump.exe
```

Sostituisci `17` con la versione installata. In alternativa, puoi mettere un percorso relativo alla cartella del progetto, per esempio `tools\postgres\bin\pg_dump.exe`. La variabile d'ambiente `PG_DUMP_PATH`, se impostata, ha la precedenza sul valore nel file `.env`; se non viene impostata, lo script cerca `pg_dump` nel `PATH`. Poi esegui dalla cartella del progetto:

```powershell
python backup_supabase.py
```

Lo script legge `DATABASE_URL` e, facoltativamente, `PG_DUMP_PATH` dall'ambiente o da `.env` e salva un dump PostgreSQL in formato custom, con data e ora UTC nel nome, nella cartella `backups/` (creata automaticamente). Il dump include schema e dati di tutti gli schemi del database accessibili all'utente di connessione. I file possono contenere dati riservati: `backups/` è esclusa da Git, non condividerla e conserva una copia anche fuori dal PC. Il dump del database non include le impostazioni del progetto Supabase o i ruoli globali del server. Lo script segnala gli errori e non lascia un file di backup finale parziale.

### Caricamento iniziale dello storico

Puoi popolare `prices` con lo storico dei prezzi dal 1° gennaio 2022 e `dividends` con tutti gli eventi storici disponibili su Yahoo Finance. Esegui manualmente `backfill_history.py` dalla cartella del progetto:

```powershell
python backfill_history.py
```

Lo script legge gli strumenti da `public.instruments` e scarica le chiusure e i dividendi da Yahoo Finance dal 1° gennaio 2022 incluso, usando `ticker_yf`. Se è vuoto, usa EODHD con `ticker_eodhd` (massimo 365 giorni; richiede `EODHD_API_TOKEN` in `.env`); se sono vuoti entrambi, usa SimpleTools con `isin_stfi` e lo storico disponibile sul sito. Per gli strumenti `Bond`, SimpleTools ricava anche le cedole dal piano del titolo, salvando soltanto le date dal 1° gennaio 2022 a oggi e ignorando quelle future; gli importi sono normalizzati per 100 di nominale. `ticker` è l'identificativo canonico usato nel database. I dividendi Yahoo sono importi per azione alle date indicate. Se per un ticker non sono disponibili prezzi, lo script mostra un avviso e passa al ticker successivo. I prezzi e i dividendi disponibili vengono salvati in un'unica transazione. Per prezzi e dividendi inserisce solo le date mancanti e lascia invariati i record già presenti. Le chiavi univoche consentono di rilanciarlo senza creare duplicati. Richiede le stesse dipendenze e `DATABASE_URL` dello script giornaliero.

Per verificare che la variabile sia caricata puoi eseguire `$env:DATABASE_URL` in PowerShell; il valore salvato nel file locale viene letto all'avvio degli script.