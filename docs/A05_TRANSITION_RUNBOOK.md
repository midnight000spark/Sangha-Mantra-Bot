# A05: maintenance transition и recovery — schema 0010

Этот документ не разрешает production deployment, remote restore или смену webhook. Владелец разрешил офлайн-подготовку и при необходимости загрузку копии D1 для офлайн-тестов; релиз требует отдельного подтверждения. Целевая schema — **0001–0010**. [Раннее A05 review](A05_LOCAL_REVIEW_2026-11-14.md) относится к историческому артефакту, а не к текущей проверке.

## Текущие границы доказательств

Для локальных тестов и native drills нужен каталог `/tmp/opencode`, принадлежащий текущему пользователю и недоступный другим (`0700`); CI создаёт его до тестов. На чистой локальной машине сначала создать этот каталог, не менять права чужого существующего каталога. Каждый прогон создаёт внутри собственный приватный подкаталог; не использовать общую папку для открытых SQL/ключей. Приведённые receipts получены с отдельной сетевой изоляцией и read-only исходниками; создание каталога само по себе изоляции не обеспечивает.

- Локальные этапы01–06 приняты: native migration/replay/fault, read-only health и synthetic backup/restore. Доказательства: `test-results/safe-production-upgrade/` (в частности `06-backup-restore/receipt.json`). Это не production GO и не доказательство полноты живой очереди.
- Исторический read-only аудит от2026-11-28 зафиксирован в частном evidence: campaign `sangha-production`, schema0001–0006, число вкладов, событий и effective total. Эти величины **не являются текущим состоянием**, назначаемой суммой или готовым pre-release backup и в публикацию не переносятся.
- Реальный архив от2026-11-28 проверен заново офлайн: полный restore0006→native upgrade0010→restore0010/reimport, сохранение записей/нулей/SENT,39native commands. Доказательства: `test-results/safe-production-upgrade/07-offline-archive/receipt.json`. Это исторический снимок, не свежая production backup. Финальные проверки фиксируются в `08-final`; provider PITR и independent/off-machine storage текущей production базы не подтверждены.
- `wrangler.jsonc` содержит предохранительные шаблонные production IDs. Не подменять их молча и не использовать шаблон как release configuration. Перед релизом отдельно согласовать точный immutable artifact, реальные bindings, non-secret config digest и attachment names секретов.
- Не менять contributions или corrections ради совпадения агрегата. Сохранить NULL и явный0; SENT токены — историческая корреляция, не признак незавершённой отправки.

## Drain → migrations → identity/boundary validation → activation

1. В отдельно согласованном окне записать ответственного, exact candidate SHA/artifact/config digest и совместимый fallback. Сохранить свежий защищённый backup и provider point, проверить восстановление отдельно. Снять приватную сверку contributions (NULL/0 overrides различать), event_log, admin_adjustments, controls/watermarks, reports/audit/resolutions, notices/claims/holds и receipts. В публичном отчёте — только counts, суммы, digests.
2. **Drain:** прекратить webhook, Cron, ручные jobs/probes и все старые invocation/waitUntil/отправки. Gateway возвращает503 для webhook без подтверждения updates; Cron отключён либо переведён на отдельно проверенный maintenance handler без writes/sends. Не использовать drop_pending_updates. Записать доказательства прекращения старых writers и результаты уже разрешённых API calls. 503 и `/silent` сами по себе drain не доказывают: silent не останавливает writers и private admin sends. Окно ограничено доступным сроком хранения upstream updates; полнота требует сверки.
**R5 P0 gate.** Рабочий артефакт остаётся незакоммиченным; локальные этапы не разрешают живой T-WINDOW или production. Старые Worker не знают о новом D1 fence: перед применением0010 нужно отдельно закрыть ingress/Cron/origin старого Worker, дождаться и сверить его invocations и все старые отправки, затем применить migration и оставить кампанию STOPPED до нового runtime. Migration не останавливает старый код. [R5 fallback contract](R5_FALLBACK_STOP_CONTRACT.md) описывает обязательный live gate; исторический T-WINDOW amendment не выдаёт новой авторизации.

3. **Migrations:** после drain проверить фактическую schema и migration ledger. Fresh: **0001→…→0010**; подтверждённая0006: **0007→0008→0009→0010**. 0007 добавляет controls/boundaries/holds;0008 читает0007 и добавляет watermarks;0009 добавляет source_event_key;0010 устанавливает STOPPED/generation0, историю попыток и защитные triggers. Все обязательны **до любого** webhook/Cron/enqueue/sender нового Worker, включая admin replies. Без0009 ledger может успеть commit до503; без0010 нет требуемого durable fence. Не редактировать исполненные миграции; прямой повтор CREATE/ALTER не идемпотентен. Wrangler ledger обеспечивает пропуск уже исполненного, но не атомарность всей пачки: при ошибке откатывается текущая migration, предыдущие остаются. При несовпадении ledger/schema после archive/PITR остановиться и согласовать reconciliation, не выполнять blind apply.
4. **Validation:** сверить все old columns, totals/zero overrides, immutable report snapshots, очереди и foreign keys. Проверить actual account/D1 UUID/bot ID/Worker/source aliases/report destination и deployment_identity соответствующего environment. Миграции не устанавливают identity или boundary. Boundary брать только из подтверждённых original source facts; health200 не доказывает enrollment. Для каждого chat alias нужна собственная boundary. Missing/unknown boundary = NO-GO; не подставлять время миграции/restore/«сейчас».
5. До открытия трафика подтвердить **свежий `/silent on`** новым Worker на изолированном административном пути либо проверенной операцией с атомарным сохранением controls + source watermark + holds. Проверить accepted receipt, фактическую policy, watermark и holds в D1. Исходное время команды должно быть позже legacy/recovery/source barrier; та же секунда после restore может быть отвергнута. Один UPDATE silent=1 не эквивалентен корректной команде. После0006 restore controls/boundaries могут быть пустыми и требуют явной validation.
6. **Activation:** только по отдельному live-плану100% вызовов направить на проверенный schema0010-compatible artifact/config; исключить mixed writers. Возвращать ingress/webhook без сброса очереди можно лишь в согласованном порядке, оставляя outbound STOPPED; Cron не включать автоматически. Подписанный reopen допустим только после сверки старых invocations/attempts и внешней очереди, с привязкой к текущим STOP event/generation/D1/bot. Сверить transition window по original IDs, receipts, event/adjustment deltas, totals, report snapshots, holds, claim/lease и UNCERTAIN. Проверить restart и webhook retry. Повтор key не даёт второй суммы; отсутствие ошибок не доказывает отсутствие пропусков. Не импортировать14950 повторно и не назначать legacy members по отсутствию строки contributions.
7. OFF — только отдельным решением после сверки. OFF сохраняет старые holds; публикации освобождать по одной после проверки Telegram. Нельзя blanket retry UNCERTAIN/FAILED_KNOWN/held queues. Уже разрешённый после последнего D1 gate API call может завершиться после смены source/policy/config.

## ADMIN_IDS: завершение отзыва

Новый env/artifact должен содержать актуальные ADMIN_IDS. Final gate охватывает ui:/admin:/alert:, включая export replies. Отзыв завершён только после **прекращения всех старых writers с прежним env**. Изменение deployment config не меняет старый invocation. Снять queue inventory, затем проверить NOTICE_AUTH_DENIED/FAILED_KNOWN без send/claim. Возврат прав автоматически FAILED_KNOWN не отправляет; явный retry снова проверяет authorization/holds/source. Уже начатый API call не отзывается. Локальный тест не доказывает срок Cloudflare drain.

## Fallback и downgrade/re-upgrade

После первого принятого Worker C update запрещено направлять Bot B на старый E2E или активировать `a59c6be`, `6692e4e`, `6573d24`, `b7cc125` и любой Worker, связанный с другой D1. Это разделило бы новые события, вклад, коррекции и outbox между D1. Старые артефакты не являются допустимым fallback.

Единственный путь восстановления после сбоя публикации или ошибочной конфигурации исправного runtime — остановить приём, сохранить upstream queue и все состояния той же D1, затем включить закреплённую **schema0010-compatible** версию с независимо проверенным bundle SHA и той же immutable identity: compatibility date/flags, bindings, ADMIN_IDS, source/report scope и D1 UUID. Ledger и schema остаются0001–0010; миграции не откатываются при code rollback. Fallback обязан сохранять durable STOP и не допускать sends старым кодом. Реальный совместимый fallback version pin пока не подтверждён. Записать реальные version/deployment assignments и отдельные readbacks phase controls. STOP и OPEN имеют разные phase config digests, совпадение полных digest не требуется. Если точный version pin, immutable identity или требуемый phase readback отсутствует либо расходится, оставить STOP. Не восстанавливать старый snapshot поверх D1.

При доказанном дефекте самого bundle fallback на этот bundle не выполняется. Закрыть ingress, отключить Cron, сохранить D1 и очередь со всеми `SENT`, `PENDING`, held, denied и `UNCERTAIN` состояниями, исправить код и получить новое независимое ревью до отдельного разрешения на TEST. Не переключать Bot B на старую D1, E2E или старый Worker. После любого фактического запуска несовместимого writer остановиться, сохранить состояние, сверить ledger/reports/outbox и получить новый recovery plan; redeploy сам расхождение не исправляет.

## R5 exact bundle contract и live STOP/drain

Обязательный TEST-only контракт, поля, требующие deployment readback, и минимальный live checklist находятся в [R5 fallback contract](R5_FALLBACK_STOP_CONTRACT.md). Этот локальный документ не является T-WINDOW authority и не подтверждает live fallback.

## Restore старого архива

`restore.ts` пишет только в новый output и отказывается перезаписывать его. Ledger/zero сохраняются; recovery_state добавляется или консервативно объединяется; все non-SENT notices/reports переходят/остаются UNCERTAIN, SENT сохраняются полностью, report_audit дополняется только при смене статуса. При schema0010 все controls переводятся в STOPPED с продвижением поколения (для отсутствующих — generation0), receipt authorization очищается, история invocations/attempts/evidence не переписывается. Неполная fence-schema отвергается. Старые claim metadata могут сохраниться: токены сами по себе не разрешают отправку. Restore **не обновляет schema**.

SQL-артефакт восстановления — финальный quarantined snapshot, а не исходная OPEN база плюс последующая остановка. Импортировать его **одной атомарной D1 batch / одной локальной Wrangler `execute --file` операцией** в новый изолированный target без writers. Не выполнять statement-by-statement и не добавлять верхнеуровневые BEGIN/COMMIT, несовместимые с D1. Локальный native drill проверяет откат всего файла при ошибке в конце. Не переносить эту проверку автоматически на remote import API с иными транзакционными границами.

Восстановить архив в отдельную D1 без writers/Telegram/Cron, проверить исходные schema/ledger, применить недостающие миграции до0010 в указанном порядке. Сверить old columns/snapshots, identity, controls/watermarks, boundary, STOP generation и recovery_state. Не выдумывать отсутствующую boundary. Сверить окно exportStartedAt→restore и внешние публикации; затем согласовать recovery и одиночные публикации, без blanket release UNCERTAIN. Для0010 даже существующий STOPPED получает новое поколение: старые admissions недействительны. Для0006 до миграции доступен лишь legacy recovery marker, не0010 fence.

**Не восстанавливать старый snapshot поверх новых подтверждённых накоплений.** Сохранить текущее состояние, восстановить snapshot отдельно, сравнить ledger и transition window, подготовить reviewable reconciliation. Ни archive, ни provider undo не возвращают Telegram updates, отсутствующие в snapshot; полнота требует внешних доказательств.

## Legacy rejected notices: операторский triage

0009 оставляет source_event_key=NULL: revision не угадывается по key/created_at. Unheld PENDING rejected:% при silent OFF будут claim-нуты и станут **FAILED_KNOWN**, last_error=`Source revision no longer confirms warning`, audit=`NOTICE_SOURCE_STALE`, claim очищен, sent_message_id=NULL. Это известный отказ **текущей** попытки до API, не доказательство отсутствия исторической публикации.

| State / gate | Новый sender | Triage |
|---|---|---|
| PENDING, no hold, silent OFF | При обработке → FAILED_KNOWN без API | Проверить source; оставить terminal отказ, не привязывать legacy row к revision вручную |
| PENDING held / silent ON | Остаётся PENDING | Не освобождать массово; после обоснованного release source gate всё равно откажет |
| SENDING с живым lease | Остаётся SENDING | Проверить старый invocation/Telegram, не отбирать claim |
| SENDING, claimed_at старше300000ms | → UNCERTAIN | Проверить Telegram; NULL claimed_at не проходит expiry predicate и требует отдельного разбора |
| UNCERTAIN | Нет auto retry | При найденной публикации notice_sent с реальным ID/причиной; не делать слепую переотправку |
| FAILED_KNOWN | Нет auto retry | Сохранить reason; manual retry не обходит source/auth gates и unbound warning снова откажет |
| SENT | Сохраняется | Не повторять и не переписывать историю |

Inventory собирать приватно для своей campaign: `notice_key LIKE 'rejected:%' AND source_event_key IS NULL`, группировка state/publication_hold/claim age плюс silent. `/notices` показывает только10 строк; полный inventory требует защищённой выборки без body/PII. Актуальные invalid/review intents создаёт обычный committed ingestion с proven revision, не ручное редактирование source_event_key. Stale-source и auth-denied — разные причины terminal non-send; оба не отправляются автоматически. Сколько таких rows в production — UNKNOWN.

## Boundary внутри секунды

Telegram message.date и original_not_before имеют целые секунды; predicate `original_date >= original_not_before` включительный. Два originals в одной секунде временной predicate не различает. В известном source chat можно дополнительно задать подтверждённый first_message_id (также inclusive); оба заданных predicate должны выполняться. IDs разных chats не сравниваются; edit_date не является временем original admission. Если разделение legacy/new внутри секунды не доказано source marker, остановить enrollment, не округлять до «сейчас». Boundary не переписывает existing contributions; edits сохраняют override0.

## Provider PITR: отдельное TEST evidence

Изолированный synthetic TEST D1 provider drill завершён со статусом `PITR_TEST_PASS` 2026-11-21. Подтверждены отдельные restore и undo receipts. Это закрывает только provider PITR subgate и не закрывает fallback R5 или production recovery. Дополнительные PITR эксперименты не требуются. Шаги ниже сохраняют процедуру выполненного drill и не дают разрешения повторять его. Interface был проверен по Wrangler 4.160.0; наличие point и retention подтверждалось только в разрешённом TEST окне.

1. Записать TEST account/UUID, остановить writers/webhook/Cron/outbound, сохранить counts/digests/schema/migration ledger и независимый encrypted export. Проверить отсутствие production bindings и пользовательских данных.
2. `bunx --no-install wrangler d1 time-travel info DB --config "$TEST_CONFIG" --json` — получить point/bookmark, сохранить private receipt и проверить доступность point.
3. Внести только synthetic marker, записать after digest. При сохранённом drain выполнить `bunx --no-install wrangler d1 time-travel restore DB --bookmark "$POINT" --config "$TEST_CONFIG" --json`. Это destructive **remote in-place** operation, она отсутствует в локальном runner. Сохранить result.bookmark и **result.previous_bookmark** (undo reference).
4. Сверить реальную schema/ledger/rows/zeros/reports/queues: marker отсутствует, базовые digests совпадают; записать наблюдаемые RPO/RTO. PITR может вернуть старую schema и pending/sending states; provider restore **не добавляет archive recovery markers**. До sends обязательна отдельно проверенная recovery quarantine и сверка Telegram.
5. Пока нет новых writers/накоплений, только на этой TEST проверить undo к previous_bookmark и повторную schema/data сверку (marker возвращается). Затем проверить необходимые миграции до0010 и полную validation recovery пути. Старое TEST evidence для0009 не доказывает0010 recovery. Ошибка = STOP с сохранением receipt/backup, не пробовать production.
6. Подписать receipt с UUID, point/undo, schema/digests, временем/результатами. Local AES-GCM restore/fault drill не заменяет provider receipt.

## Production preflight: GO / NO-GO

GO — возможность предложить serial cutover владельцу, **не разрешение начать его**. Все пункты подтверждаются в live preview A08 и отдельном A09 scope:

- [ ] Одобрены exact candidate source/artifact/config digest и schema0010-compatible fallback; schema0001–0010 и recovery путь проверены. Незакоммиченные изменения учитываются content hashes, а не только HEAD.
- [ ] Actual account/D1/Worker/bot/source/report identities совпадают; placeholders заменены отдельно проверенным artifact; secrets приватны.
- [ ] Подтверждена inclusive boundary каждого source с точностью секунды; unknown/missing = NO-GO.
- [ ] Сверены **свежие** actual total, все contributions/NULL/zero overrides, events/adjustments и SENT snapshots. Исторический аудит и синтетические прогоны не задают целевые значения; тестовые message ID не разрешают реальные коррекции.
- [ ] Есть свежий encrypted backup, доступные provider point/undo и успешный isolated TEST PITR receipt с schema/quarantine checks.
- [ ] Доказан drain webhook/Cron/manual/inflight, ADMIN_IDS актуальны; upstream queue не сброшена; есть временной бюджет и сверка полноты.
- [ ] Подтверждены silent ON/watermark/holds; есть приватный triage legacy rejected, UNCERTAIN, claims/lease и внешних публикаций.
- [ ] Выполнен A06 native human TEST / daily-report-silent cycle; A07 capacity evidence либо явно принят MAINTENANCE_ONLY_RISK_ACCEPTED в разрешённом scope, без capacity PASS при unknown.
- [ ] Назначены monitoring/STOP thresholds и ответственный за transition-window reconciliation; владелец явно разрешил A09 для конкретного окна/artifact.

Любое отсутствующее обязательное доказательство, ошибка сверки, неподтверждённый drain/boundary, несовместимый fallback или отсутствие live approval = NO-GO. До activation сохранять drain; после новых commits не возвращать старую базу. Локальный PASS не объявляет production readiness.

## Read-only health

Аутентифицированный `/health` ничего не инициализирует и не записывает; неверная identity/schema возвращает sanitized503. Валидная schema с STOP/holds/recovery может вернуть HTTP200 и `ready:false`: транспортный статус не заменяет readiness. Проверять `outbound.state`, generation, `readiness.blockers` и `readiness.external=not_assessed`. Endpoint не доказывает Telegram queue, внешний drain, независимую копию backup или production GO. Во время старого runtime не вызывать его исторический `/health` как read-only probe: старый обработчик мог выполнять initialization.
