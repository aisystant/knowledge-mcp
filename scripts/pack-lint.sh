#!/usr/bin/env bash
# see WP-242 Ф5, DP.SC.WP-132
# Pack pre-commit lint — проверяет изменённые .md файлы в Pack-репо на соответствие норме.
# Режим: предупреждение (exit 0), не блокировка.
# Требуется bash >= 3.x (macOS совместимо).
#
# Норма: ontology.md (колонка FPF-понятие) + Ф3 двуязычность (name_ru/name_en).
#
# Критерии (для файлов с frontmatter id:):
#   [R1] related: — хотя бы одна связь (U.* или Pack-ID вида XX.TYPE.NNN)
#   [R2] name_ru или name_en — хотя бы одно из двух (предпочтительно оба)
#   [R3] summary или definition — непустое
#
# Исключения (не проверяются):
#   - файлы без frontmatter id: (не Pack-понятия: README, CHANGELOG, WORKPLAN, ontology)
#   - файлы из папок: spec/, docs/, archive/, inbox/, _* (тестовые)

set -euo pipefail

# --- [R4] Глобальная проверка ID-коллизий (БЛОКИРУЮЩАЯ, до early-exit) ---
# Каждый ID из frontmatter (`id:`) должен быть уникален в репо.
# Источник: WP-7 Ф-PACK-COLLISIONS (18 мая 2026) — обнаружено 14 коллизий, вызванных
# параллельной разработкой без проверки свободного номера.
#
# Восстановлено 2026-07-27 (после того же класса потери, что и весь Ф6.2 —
# f6_placement_linter.py/install-pack-hooks.sh отсутствовали на диске несмотря на
# карточку WP-429). До фикса R4 реконструировал ID по basename-regex
# (`^[A-Z]+\.[A-Z]+\.[0-9]+`), который схлопывает легитимные буквенно/числовые
# суффиксные варианты одной темы (`RHE.ILL.403-1`..`403-5`, `RHE.ILL.359a`/`359b`)
# в общий базовый номер — источник ~40 ложных "коллизий" в PACK-rhetoric при первой
# попытке установить hooks (заход 1). Читать реальный `id:` из frontmatter вместо
# реконструкции по имени файла — тот же класс фикса, что PACK-rhetoric уже получил.
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || echo .)"
R4_SKIP_PATTERN='(spec/|docs/|archive/|inbox/|\.git/|WORKPLAN|CHANGELOG|README|ONTOLOGY|ontology\.md|CLAUDE|CONTRIBUTING|STAGING|params\.yaml|REPO-TYPE|MAPSTRATEGIC|^_)'
R4_ALLOWLIST="$REPO_ROOT/.pack-lint-id-allowlist"

r4_get_id() {
  awk '/^---$/{c++; if(c==2) exit} c==1 && /^id:/{gsub(/^id:[[:space:]]*/, ""); gsub(/"/, ""); print; exit}' "$1"
}

# `|| true` в конце — защита от find/awk exit 1 при пустом результате с set -e/pipefail
COLLISIONS=$(find "$REPO_ROOT" -name "*.md" -type f 2>/dev/null \
  | while read -r f; do
      rel="${f#$REPO_ROOT/}"
      echo "$rel" | grep -qE "$R4_SKIP_PATTERN" && continue
      doc_id=$(r4_get_id "$f")
      [ -n "$doc_id" ] && echo "$doc_id"
    done \
  | sort | uniq -c | awk '$1>1{print $2}' || true)

if [ -f "$R4_ALLOWLIST" ]; then
  while IFS= read -r allowed_id; do
    [ -z "$allowed_id" ] && continue
    case "$allowed_id" in \#*) continue ;; esac
    COLLISIONS=$(echo "$COLLISIONS" | grep -vxF "$allowed_id" || true)
  done < "$R4_ALLOWLIST"
fi

if [ -n "$COLLISIONS" ]; then
  echo ""
  echo "❌ pack-lint [R4]: обнаружены ID-коллизии (два файла с одинаковым 'id:' в frontmatter):"
  echo ""
  echo "$COLLISIONS" | while read coll_id; do
    echo "  [$coll_id]:"
    find "$REPO_ROOT" -name "*.md" -type f 2>/dev/null | while read -r f; do
      rel="${f#$REPO_ROOT/}"
      echo "$rel" | grep -qE "$R4_SKIP_PATTERN" && continue
      [ "$(r4_get_id "$f")" = "$coll_id" ] && echo "    $rel"
    done
  done
  echo ""
  echo "Каждый ID должен быть уникален в репо (ссылки ломаются при дублях)."
  echo "Решение: переименовать один из файлов на следующий свободный ID того же типа,"
  echo "         обновить 'id:' внутри файла + slug-ссылки на него во всём IWE."
  echo "Легитимное намеренное совпадение (напр. двуязычная пара canon/snapshot) —"
  echo "         добавить ID в $REPO_ROOT/.pack-lint-id-allowlist."
  echo ""
  echo "🚫 Коммит заблокирован."
  exit 1
fi

# --- [R0.6] Touch-триггер: здоровье застейдженного routing.yaml (WP-429 Ф6.6) ---
# Правка самого контракта размещения перевалидирует себя перед коммитом — та же
# точка отказа, что инцидент DP.FM.296/301 (протухший путь в карте маршрутизации
# молча ломает размещение). Health-check полного корпуса — недельный backstop
# в week-close.after.md; этот триггер ловит порчу в момент правки, не через неделю.
ROUTING_YAML_STAGED=$(git diff --cached --name-only --diff-filter=ACMR 2>/dev/null | grep -E 'routing\.yaml$' || true)
if [ -n "$ROUTING_YAML_STAGED" ]; then
  ROUTING_HEALTH="$(dirname "$0")/f6_6_routing_map_health.py"
  if [ -f "$ROUTING_HEALTH" ] && command -v python3 >/dev/null 2>&1; then
    while IFS= read -r ry_file; do
      [ -z "$ry_file" ] && continue
      if ! python3 "$ROUTING_HEALTH" --check "$REPO_ROOT/$ry_file"; then
        echo ""
        echo "❌ pack-lint [R0.6]: $ry_file — протухший 'dir:' или невалидный 'id_pattern:'."
        echo "🚫 Коммит заблокирован."
        exit 1
      fi
    done <<< "$ROUTING_YAML_STAGED"
  fi
fi

# --- [R7] Критичный гейт Pack (WP-474 Ф11, риск-based) ---
# Разрешение 11.08 (пир-сессия wp481-f251-arch-batch §4 п.3): обязательная
# проверка перед слиянием только для критичных путей пакета (структура,
# манифест, реестр); для контентных правок — автопропуск. /verify pack
# (DP.SC.193, package-adequacy) — LLM-семантическая проверка, синхронно из
# bash-хука не вызывается, поэтому гейт не пытается её симулировать: при
# попадании diff в критичный класс безусловно требуется осознанный тег
# [pack-critical-change: <причина>] в сообщении коммита (проверяет commit-msg).
# (30.10, РП-484 Ф267 п.5: прежнее имя [pack-gate-bypass: ...] читалось как обход
# защиты и агенту не давалось; commit-msg принимает оба имени, пока копии не обновятся.)
# Причина текстом — неформальное, ретроспективно проверяемое свидетельство,
# тот же уровень доверия, что уже принят для [no-registry-touch] и
# [routing-bypass] в этой кодовой базе — не криптографическое доказательство
# (отклонено как спекулятивная сложность пир-сессией 2026-09-08-15-
# wp474-f11-pack-risk-gate, Kimi+Codex, раунды 4-5).
# Известное поведение (то же, что уже принято для ROUTING_BYPASS_USED):
# merge-коммит, затрагивающий критичный путь, тоже потребует тег в сообщении
# слияния; `git commit --amend` без новых staged-правок не перезапускает
# проверку (git diff --cached пуст относительно HEAD).
GIT_DIR_R7="$(git rev-parse --git-dir)"
rm -f "$GIT_DIR_R7/PACK_GATE_BYPASS_USED"

# Не заякорено на начало строки (^) — большинство Pack-репо кладут структуру
# под pack/<domain>/, не в корень (та же двойная проверка "корень ИЛИ pack/<domain>/",
# что уже используют DISJOINTNESS_FILE/MANIFEST_FILE выше в этом файле); критичный
# путь — сегмент где угодно в пути, не только от начала.
#
# Два разных класса критичности (найдено 08.09, живой вопрос пилота — риск не
# был замечен ни на одном из шести раундов пир-сессии):
# - governance (манифест, реестр карточек имён) — само по себе редкое, штучное
#   изменение; критично при ЛЮБОЙ операции, включая создание.
# - structure (файл внутри 01-…11-…) — рутинная контентная работа (в т.ч.
#   массовое извлечение экстрактором) создаёт здесь НОВЫЕ файлы постоянно;
#   если считать критичным любое создание, тег стал бы обязателен на каждый
#   обычный коммит новой сущности — прямо против цели «контент — автопропуск».
#   Критично для structure — только risk-операции над УЖЕ существующим файлом:
#   удаление/переименование/копирование, или правка критичного поля/заголовка
#   (см. ветку M ниже). Создание нового файла внутри structure — не критично.
R7_GOVERNANCE_PATH='(^|/)(00-pack-manifest\.md|09-name-cards/)'
R7_STRUCTURE_PATH='(^|/)(0[1-9]-|1[01]-)'
R7_SAFE_FIELDS='^(editor|last_reviewed|tags)$'
r7_critical=false

# Извлечь только frontmatter-блок (между первыми двумя '---'), не весь файл —
# иначе обычная строка тела вида "Note:"/"See:" ошибочно читается как поле.
# Отсортированные "key: value"-строки (не только имена) — нужны обе части,
# иначе смена ЗНАЧЕНИЯ уже существующего поля (напр. status: draft → mature)
# осталась бы незамеченной при сравнении одних лишь имён полей.
r7_frontmatter_lines() {
  # A file with no real `---`-delimited YAML frontmatter is "nothing to
  # compare", not an error — three ways that showed up as a silent
  # whole-script abort (00-pack-manifest.md: markdown headings + a fenced
  # ```yaml block, no frontmatter, but several bare `---` used as body
  # dividers further down; PD.MAP.001.md: real frontmatter, but also large
  # enough to contain a later, unrelated `---`):
  #   1. Zero `---` lines at all: the old awk|grep pipe hit grep's exit-1
  #      "no match", which `pipefail` propagated into the bare `var=$(...)`
  #      assignments at the two call sites below, and `set -e` killed the
  #      script with no output.
  #   2. Two-or-more `---` further down a *live* upstream pipe (`git show`):
  #      the old awk's `c==2{exit}` fired on the second one, closing its
  #      read end while `git show` was still writing — SIGPIPE killed `git
  #      show`, same silent `set -e` abort.
  #   3. Two-or-more `---` anywhere, even against an already-buffered string:
  #      the same `exit` closes awk's read end while its own `printf`
  #      producer is still writing — SIGPIPE kills `printf` instead, same
  #      abort. Draining input into a variable first only fixes case 2, not
  #      this one — it just moves the live pipe one level down.
  # `c==1` alone (no `exit`) is exactly as correct: once a real second `---`
  # sets c=2, `c==1` is already false for every line from there on, with or
  # without an early stop — the `exit` was only ever a speed optimization
  # for large files being read live, not a correctness requirement here.
  local content
  content=$(cat "$1" 2>/dev/null)
  case "$content" in
    ---*) printf '%s\n' "$content" | awk '/^---$/{c++} c==1' | { grep -E '^[a-zA-Z_]+:' || true; } | sort ;;
    *) : ;;
  esac
}

R7_ENTRIES=$(git diff --cached --name-status -M -C --diff-filter=ACDMR 2>/dev/null || true)
while IFS=$'\t' read -r r7_status r7_path r7_path2; do
  [ -z "$r7_status" ] && continue
  for r7_p in "$r7_path" "$r7_path2"; do
    [ -z "$r7_p" ] && continue
    r7_is_governance=false
    echo "$r7_p" | grep -qE "$R7_GOVERNANCE_PATH" && r7_is_governance=true
    r7_is_structure=false
    echo "$r7_p" | grep -qE "$R7_STRUCTURE_PATH" && r7_is_structure=true
    { $r7_is_governance || $r7_is_structure; } || continue
    case "$r7_status" in
      A*)
        # Создание нового файла: манифест/реестр карточек имён — редкое,
        # штучное действие, критично всегда. Новая сущность внутри 01-…11-… —
        # рутинная контентная работа (в т.ч. массовое извлечение экстрактором),
        # автопропуск.
        $r7_is_governance && r7_critical=true
        ;;
      D*|R*|C*)
        r7_critical=true ;;
      M)
        # Правка существующего файла структуры: сравниваем ТОЛЬКО frontmatter
        # версии до и после (HEAD vs staged) — изменённое поле вне safe-списка
        # критично; правки тела файла (в т.ч. строки "Слово:") не в счёт.
        r7_fm_old=$(git show "HEAD:$r7_p" 2>/dev/null | r7_frontmatter_lines /dev/stdin)
        r7_fm_new=$(r7_frontmatter_lines "$r7_p")
        r7_fields=$(comm -3 <(echo "$r7_fm_old") <(echo "$r7_fm_new") \
          | sed -E 's/^\t?([a-zA-Z_]+):.*/\1/' | sort -u)
        while IFS= read -r r7f; do
          [ -z "$r7f" ] && continue
          echo "$r7f" | grep -qE "$R7_SAFE_FIELDS" || r7_critical=true
        done <<< "$r7_fields"
        git diff --cached -U0 -- "$r7_p" 2>/dev/null | grep -qE '^[+-]## ' && r7_critical=true
        ;;
    esac
  done
done <<< "$R7_ENTRIES"

if $r7_critical; then
  touch "$GIT_DIR_R7/PACK_GATE_BYPASS_USED"
  echo ""
  echo "⚠️  pack-lint [R7]: коммит трогает критичный путь Pack (манифест / name-cards / структура SPF)."
  echo "   Обязателен тег [pack-critical-change: <причина>] в сообщении коммита — commit-msg заблокирует без него."
  echo "   Причина текстом — неформальное свидетельство ('прошёл /verify pack, seedOnly' и т.п.), не крипто-доказательство."
fi

# --- [R8] Persons ban: names and contacts of concrete people (BLOCKING, WP-526 Ф21) ---
# A Pack holds what is true for a role, not for a person (SPF/CLAUDE.md §5.4,
# pilot decision 2026-12-21). The checker lives in SPF (scripts/check-pack-persons.py,
# SPF#6); its exceptions file `.pack-persons-allow` sits at the Pack root.
# The staged content is checked, not the working tree: staged added/copied/modified/
# renamed .md/.yaml/.yml files (and the staged or committed .pack-persons-allow) are
# exported from the index into a temporary tree. Called with no file arguments the
# checker scans its whole root, so an empty list must never reach it.
# The checker is looked up the same way the Pack hook finds this script
# (${IWE_ROOT:-$HOME/IWE}); a missing checker or python3 only warns — the GitHub
# check pack-persons.yml is planned as a second layer but is not in the Packs yet
# (WP-526 Ф21), so today this hook is the only layer. Any other checker failure blocks.
PERSONS_CHECK="${PACK_PERSONS_CHECK:-${IWE_ROOT:-$HOME/IWE}/SPF/scripts/check-pack-persons.py}"
R8_FILES=()
while IFS= read -r -d '' r8_path; do
  case "$r8_path" in
    *.md|*.yaml|*.yml) R8_FILES+=("$r8_path") ;;
  esac
done < <(git diff --cached -z --name-only --diff-filter=ACMR 2>/dev/null || true)

r8_block() {
  echo ""
  echo "❌ pack-lint [R8]: $1 Commit blocked."
  shift
  local line
  for line in "$@"; do echo "   $line"; done
  exit 1
}

if [ "${#R8_FILES[@]}" -gt 0 ]; then
  if [ ! -f "$PERSONS_CHECK" ] || ! command -v python3 >/dev/null 2>&1; then
    echo "⚠️  pack-lint [R8]: persons check skipped — checker not found ($PERSONS_CHECK) or python3 missing. No other layer checks persons yet: install SPF and python3."
  else
    R8_TREE=$(mktemp -d) || r8_block "cannot create a temporary directory for the staged content."
    trap 'rm -rf -- "$R8_TREE"' EXIT
    r8_export=("${R8_FILES[@]}")
    if git ls-files --error-unmatch -- .pack-persons-allow >/dev/null 2>&1; then
      r8_export+=(".pack-persons-allow")
    fi
    printf '%s\0' "${r8_export[@]}" | git checkout-index -z --stdin --prefix="$R8_TREE/" \
      || r8_block "cannot export the staged files for the persons check."
    r8_rc=0
    python3 "$PERSONS_CHECK" --root "$R8_TREE" -- "${R8_FILES[@]}" || r8_rc=$?
    case "$r8_rc" in
      0) ;;
      1)
        r8_block "names or contacts of concrete people in the staged content (list above)." \
          "Write the role instead of the name; rosters and meeting attributions go to the governance repo;" \
          "deliberate exceptions (source authors, public figures, fictional personas) go to .pack-persons-allow."
        ;;
      *)
        r8_block "the persons checker failed with code $r8_rc ($PERSONS_CHECK)." \
          "Fix or update the SPF checkout; the check is not skipped silently."
        ;;
    esac
  fi
fi

# --- [R5] Загрузка disjointness registry (если есть) ---
DISJOINTNESS_FILE=""
DISJOINT_PAIRS=""
if [ -f "$REPO_ROOT/pack/mim/01-domain-contract/disjointness.md" ]; then
  DISJOINTNESS_FILE="$REPO_ROOT/pack/mim/01-domain-contract/disjointness.md"
elif [ -f "$REPO_ROOT/01-domain-contract/disjointness.md" ]; then
  DISJOINTNESS_FILE="$REPO_ROOT/01-domain-contract/disjointness.md"
fi

if [ -n "$DISJOINTNESS_FILE" ]; then
  DISJOINT_PAIRS=$(awk '/^disjoint_pairs:/{p=1; next} /^[a-zA-Z#]/ && !/^    /{if(p) p=0} p' "$DISJOINTNESS_FILE" | \
    awk '/class_a:/{a=$2} /class_b:/{b=$2; print a "|" b}')
fi

# --- [R6-узкий] Загрузка constraints из 00-pack-manifest.md (если есть) ---
MANIFEST_FILE=""
if [ -f "$REPO_ROOT/pack/mim/00-pack-manifest.md" ]; then
  MANIFEST_FILE="$REPO_ROOT/pack/mim/00-pack-manifest.md"
elif [ -f "$REPO_ROOT/00-pack-manifest.md" ]; then
  MANIFEST_FILE="$REPO_ROOT/00-pack-manifest.md"
fi

VALID_CONSTRAINT_TARGETS="M|WP|D|R|FM|CHR|MAP|SC|SOTA|FMT|PRG|FORM|SOP"

# --- Определить изменённые файлы (для R1-R5) ---
if git rev-parse --verify HEAD &>/dev/null; then
  CHANGED=$(git diff --cached --name-only --diff-filter=ACM | grep '\.md$' || true)
else
  CHANGED=$(git diff --cached --name-only | grep '\.md$' || true)
fi

if [ -z "$CHANGED" ]; then
  exit 0
fi

# --- Константы ---
SKIP_PATHS_PATTERN='(spec/|docs/|archive/|inbox/|\.git/|WORKPLAN|CHANGELOG|README|ONTOLOGY|ontology\.md|CLAUDE|CONTRIBUTING|STAGING|params\.yaml|REPO-TYPE|MAPSTRATEGIC|^_)'

WARNINGS=0
FILES_CHECKED=0
FILES_SKIPPED=0
REPORT=""

# --- Вспомогательные функции ---

# Извлечь frontmatter (содержимое между первыми ---)
get_frontmatter() {
  awk '/^---$/{c++; if(c==2) exit} c==1' "$1"
}

has_frontmatter() {
  head -3 "$1" | grep -q '^---$'
}

get_id() {
  get_frontmatter "$1" | awk '/^id:/{gsub(/^id:[[:space:]]*/, ""); gsub(/"/, ""); print; exit}'
}

# Проверить наличие related: с хотя бы одним ID (XX.TYPE.NNN или U.Something)
has_related_ids() {
  get_frontmatter "$1" | awk '
    /^related:/{p=1; next}
    p && /^[^ \t]/{p=0}
    p && /[A-Z][A-Z0-9]*\.[A-Z][A-Z0-9]/{found=1}
    END{exit !found}
  '
}

# Проверить непустое поле в frontmatter
has_nonempty_field() {
  local file="$1"
  local key="$2"
  local val
  val=$(get_frontmatter "$file" | grep "^${key}:" | sed "s/^${key}:[[:space:]]*//" | tr -d '"')
  [ -n "$val" ] && [ "$val" != '""' ]
}

# --- Проверить каждый файл ---
while IFS= read -r rel_file; do
  # Пропустить по пути
  basename_file=$(basename "$rel_file")
  if echo "$rel_file" | grep -qE "$SKIP_PATHS_PATTERN" || echo "$basename_file" | grep -q '^_'; then
    FILES_SKIPPED=$((FILES_SKIPPED + 1))
    continue
  fi

  # Файл должен существовать
  if [ ! -f "$rel_file" ]; then
    FILES_SKIPPED=$((FILES_SKIPPED + 1))
    continue
  fi

  # Нужен frontmatter
  if ! has_frontmatter "$rel_file"; then
    FILES_SKIPPED=$((FILES_SKIPPED + 1))
    continue
  fi

  # Только Pack-понятия (с id:)
  doc_id=$(get_id "$rel_file")
  if [ -z "$doc_id" ]; then
    FILES_SKIPPED=$((FILES_SKIPPED + 1))
    continue
  fi

  FILES_CHECKED=$((FILES_CHECKED + 1))
  file_warns=""

  # [R1] related: с хотя бы одним ID
  if ! has_related_ids "$rel_file"; then
    file_warns="${file_warns}  [R1] related: отсутствует или пустой (норма: ≥1 связь с U.* или Pack-ID)\n"
    WARNINGS=$((WARNINGS + 1))
  fi

  # [R2] name_ru и/или name_en
  has_ru=false
  has_en=false
  has_nonempty_field "$rel_file" "name_ru" && has_ru=true || true
  has_nonempty_field "$rel_file" "name_en" && has_en=true || true

  if ! $has_ru && ! $has_en; then
    file_warns="${file_warns}  [R2] name_ru и name_en отсутствуют (Ф3 двуязычность)\n"
    WARNINGS=$((WARNINGS + 1))
  elif ! $has_ru; then
    file_warns="${file_warns}  [R2] name_ru отсутствует\n"
    WARNINGS=$((WARNINGS + 1))
  elif ! $has_en; then
    file_warns="${file_warns}  [R2] name_en отсутствует\n"
    WARNINGS=$((WARNINGS + 1))
  fi

  # [R3] summary или definition
  has_smry=false
  has_def=false
  has_nonempty_field "$rel_file" "summary" && has_smry=true || true
  has_nonempty_field "$rel_file" "definition" && has_def=true || true

  if ! $has_smry && ! $has_def; then
    file_warns="${file_warns}  [R3] summary/definition отсутствуют\n"
    WARNINGS=$((WARNINGS + 1))
  fi

  # [R5] disjointness check (only if disjointness.md exists and file has type/types)
  if [ -n "$DISJOINT_PAIRS" ]; then
    file_types_raw=$(get_frontmatter "$rel_file" | awk '
      /^type:/{gsub(/^type:[[:space:]]*/, ""); gsub(/"/, ""); print; next}
      /^types:/{p=1; next}
      p && /^  -/{gsub(/^  -[[:space:]]*/, ""); gsub(/"/, ""); print; next}
      p && /^[^ \t]/{p=0}
    ')
    if [ -n "$file_types_raw" ]; then
      while IFS='|' read -r class_a class_b; do
        [ -z "$class_a" ] || [ -z "$class_b" ] && continue
        has_a=false
        has_b=false
        while IFS= read -r t; do
          [ -z "$t" ] && continue
          if echo "$t" | grep -qxF "$class_a"; then has_a=true; fi
          if echo "$t" | grep -qxF "$class_b"; then has_b=true; fi
        done <<< "$file_types_raw"
        if $has_a && $has_b; then
          file_warns="${file_warns}  [R5] disjointness violation: entity maps to both '$class_a' and '$class_b' (see disjointness.md)\n"
          WARNINGS=$((WARNINGS + 1))
        fi
      done <<< "$DISJOINT_PAIRS"
    fi
  fi

  # Добавить в отчёт если есть предупреждения
  if [ -n "$file_warns" ]; then
    REPORT="${REPORT}📄 ${rel_file}  [${doc_id}]\n${file_warns}\n"
  fi

done <<< "$CHANGED"

# --- [R6-узкий] Validate constraints section in 00-pack-manifest.md ---
if [ -n "$MANIFEST_FILE" ] && echo "$CHANGED" | grep -q "00-pack-manifest.md"; then
  manifest_constraints=$(get_frontmatter "$MANIFEST_FILE" | awk '/^constraints:/{p=1; next} p && /^[^ \t]/{p=0} p')
  if [ -n "$manifest_constraints" ]; then
    # Check each constraint has target and required_fields
    constraint_issues=""
    while IFS= read -r line; do
      if echo "$line" | grep -q "target:"; then
        ct=$(echo "$line" | sed 's/.*target:[[:space:]]*//' | tr -d '"' | tr -d "'")
        if ! echo "$VALID_CONSTRAINT_TARGETS" | grep -q "\b$ct\b"; then
          constraint_issues="${constraint_issues}  Unknown constraint target '$ct' (valid: $VALID_CONSTRAINT_TARGETS)\n"
        fi
      fi
      if echo "$line" | grep -q "required_fields:"; then
        rf=$(echo "$line" | sed 's/.*required_fields:[[:space:]]*//' | tr -d '[]' | tr -d '"')
        if [ -z "$rf" ] || [ "$rf" = "null" ]; then
          constraint_issues="${constraint_issues}  Empty required_fields in constraint\n"
        fi
      fi
    done <<< "$manifest_constraints"
    if [ -n "$constraint_issues" ]; then
      REPORT="${REPORT}📄 $(basename "$MANIFEST_FILE")  [manifest constraints]\n${constraint_issues}\n"
      WARNINGS=$((WARNINGS + 1))
    fi
  fi
fi

# --- Вывод ---
if [ "$WARNINGS" -eq 0 ]; then
  echo "✅ pack-lint: $FILES_CHECKED файлов проверено, нарушений нет (пропущено: $FILES_SKIPPED, R4 коллизий: 0)"
  exit 0
fi

echo ""
echo "⚠️  pack-lint: $FILES_CHECKED файлов проверено, $WARNINGS предупреждений (пропущено: $FILES_SKIPPED, R4 коллизий: 0)"
echo ""
printf "%b" "$REPORT"
echo "ℹ️  Норма: ontology.md (FPF-понятие) + Ф3 двуязычность. Коммит не заблокирован."
echo ""

exit 0
