import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type {
  Genre,
  SortOption,
  Title,
} from "../../bindings/doramaw/internal/models/models.js";
import { Catalog, errorText, imageUrl, on } from "../api";
import * as SettingsService from "../../bindings/doramaw/internal/app/settingsservice.js";
import type { CatalogFilters } from "../../bindings/doramaw/internal/models/models.js";
import { useApp } from "../context";
import { useMediaQuery } from "../hooks";
import {
  Empty,
  ErrorBox,
  Icon,
  Poster,
  ScrollToTop,
  SkeletonCard,
  SkeletonGrid,
  gridColumns,
} from "../components";
import { navigate } from "../router";

// Binding allows null for the slice; we always keep a non-null array locally.
type StoredFilters = Omit<CatalogFilters, "countries"> & {
  countries: string[];
};

const EMPTY_FILTERS: StoredFilters = {
  countries: [],
  genre: 0,
  yearFrom: "",
  yearTo: "",
  sort: "",
  blOnly: false,
  hideNoEpisodes: false,
  kind: "",
};

function normalize(
  data: Partial<CatalogFilters> | null | undefined,
): StoredFilters {
  if (!data || typeof data !== "object") return { ...EMPTY_FILTERS };
  return {
    countries: Array.isArray(data.countries)
      ? data.countries.filter((c): c is string => typeof c === "string")
      : [],
    genre:
      typeof data.genre === "number" && Number.isFinite(data.genre)
        ? data.genre
        : 0,
    yearFrom: typeof data.yearFrom === "string" ? data.yearFrom : "",
    yearTo: typeof data.yearTo === "string" ? data.yearTo : "",
    sort: typeof data.sort === "string" ? data.sort : "",
    blOnly: data.blOnly === true,
    hideNoEpisodes: data.hideNoEpisodes === true,
    kind: data.kind === "movie" || data.kind === "series" ? data.kind : "",
  };
}

// Состояние каталога живёт между переходами в карточку и обратно:
// фильтры, страница и позиция прокрутки восстанавливаются на ремоунте.
let memoryFilters: StoredFilters | null = null;
let memoryPage = 1;
let memoryScroll = 0;
let memoryItems: Title[] | null = null;
let memoryTotalPages = 1;
let memoryBlTag = 0;
// Числа серий с озвучкой живут между переходами вместе со списком:
// повторный запрос к серверу им не нужен.
let memoryDubCounts: Record<string, number> = {};
// Поисковый запрос хранится только в памяти сессии: в сохранённых фильтрах
// (CatalogFilters) поля для него нет, поэтому в SettingsService его не пишем.
let memoryQuery = "";
// Провайдер, ради которого память заполнена: при переключении каталогов
// фильтры, список и прокрутка чужого провайдера сбрасываются.
let memoryProvider = "adrama";

function resetMemoryFor(next: string): void {
  if (memoryProvider === next) return;
  memoryProvider = next;
  memoryFilters = null;
  memoryPage = 1;
  memoryScroll = 0;
  memoryItems = null;
  memoryTotalPages = 1;
  memoryBlTag = 0;
  memoryDubCounts = {};
  memoryQuery = "";
}
// Пороги прокрутки .content для схлопывания блока фильтров (гистерезис):
// схлопываемся при scrollTop >= COLLAPSE_AT, раскрываемся только при
// scrollTop < EXPAND_AT. Схлопывание меняет высоту sticky-блока, и браузерный
// scroll anchoring откатывает scrollTop назад, зацикливая переключение
// (блок моргает). Поэтому scroll anchoring отключён для всей страницы каталога
// (.catalog-page), а раскрытие происходит только у самого верха.
const COLLAPSE_AT = 80;
const EXPAND_AT = 8;

// Каталог лежит в прокручиваемом контейнере .content, а не в самом окне:
// прокручивать и восстанавливать надо именно его.
function scroller(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".content");
}

// Обложки новых карточек греем заранее: пока пользователь смотрит верх
// списка, картинки нижележащих карточек уже лежат в кэше вьювера, и при
// прокрутке они появляются без задержки. Прогрев ограничен по числу
// параллельных запросов, повторный прогрев одного URL исключается.
const PRELOAD_ACTIVE = 6;
const warmedPosters = new Set<string>();

function preloadPosters(titles: Title[]): void {
  const urls: string[] = [];
  for (const t of titles) {
    const url = imageUrl(t.posterPath, "w342");
    if (url && !warmedPosters.has(url)) {
      warmedPosters.add(url);
      urls.push(url);
    }
  }
  let next = 0;
  let active = 0;
  const step = () => {
    while (active < PRELOAD_ACTIVE && next < urls.length) {
      const img = new Image();
      const url = urls[next++];
      active++;
      const done = () => {
        active--;
        step();
      };
      img.onload = done;
      img.onerror = done;
      img.src = url;
    }
  };
  step();
}

// scrollTo двигает список. Восстановление позиции делаем без анимации,
// иначе плавная прокрутка успевает сбиться при перерисовке.
function scrollTo(y: number, instant = false): void {
  const el = scroller();
  if (!el) {
    window.scrollTo(0, y);
    return;
  }
  if (!instant) {
    el.scrollTop = y;
    return;
  }
  const prev = el.style.scrollBehavior;
  el.style.scrollBehavior = "auto";
  el.scrollTop = y;
  el.style.scrollBehavior = prev;
}

export default function CatalogPage({
  provider = "adrama",
}: {
  provider?: string;
}) {
  resetMemoryFor(provider);
  const { bump, settings, refresh } = useApp();
  const narrow = useMediaQuery("(max-width: 900px)");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Прокрутка .content ниже порога — блок фильтров схлопнут в компактную строку.
  const [scrolledDown, setScrolledDown] = useState(false);
  const [saved, setSaved] = useState<StoredFilters>(
    memoryFilters ?? EMPTY_FILTERS,
  );
  const savedRef = useRef<StoredFilters>(memoryFilters ?? EMPTY_FILTERS);
  const appliedRef = useRef(false);
  const restoring = memoryItems !== null;
  const restoreScrollRef = useRef<number | null>(
    restoring ? memoryScroll : null,
  );
  const [countries, setCountries] = useState<string[]>(saved.countries);
  const [countryList, setCountryList] = useState<Genre[]>([]);
  const [sortOptions, setSortOptions] = useState<SortOption[]>([]);
  const [blTag, setBlTag] = useState<number>(memoryBlTag);
  const [blOnly, setBlOnly] = useState(saved.blOnly);
  const [hideNoEpisodes, setHideNoEpisodes] = useState(saved.hideNoEpisodes);
  const [genre, setGenre] = useState(saved.genre);
  const [yearFrom, setYearFrom] = useState(saved.yearFrom);
  const [yearTo, setYearTo] = useState(saved.yearTo);
  const [sort, setSort] = useState(saved.sort);
  const [kind, setKind] = useState(saved.kind);
  // queryDraft — значение поля поиска прямо сейчас; query — применённое
  // (после дебаунса) значение, которое уходит в Catalog.Discover и filterKey.
  const [query, setQuery] = useState(memoryQuery);
  const [queryDraft, setQueryDraft] = useState(memoryQuery);
  const [page, setPage] = useState(restoring ? memoryPage : 1);
  const [items, setItems] = useState<Title[]>(
    restoring ? (memoryItems ?? []) : [],
  );
  const [genres, setGenres] = useState<Genre[]>([]);
  const [loading, setLoading] = useState(!restoring || !memoryItems);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [totalPages, setTotalPages] = useState(
    restoring ? memoryTotalPages : 1,
  );
  const [reachedEnd, setReachedEnd] = useState(false);
  // Цепочка автозагрузки страниц поиска прервана ошибкой: далее страницы
  // подгружаются только прокруткой.
  const [searchBroken, setSearchBroken] = useState(false);
  const [dubCounts, setDubCounts] =
    useState<Record<string, number>>(memoryDubCounts);
  const itemsRef = useRef<Title[]>(restoring ? (memoryItems ?? []) : []);
  const skipRestoreRef = useRef(restoring);
  // Ref на поле поиска: нужен, чтобы «Сбросить» возвращало в него фокус.
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // На мобильном схлопывание не вводится — компактный режим только на десктопе.
  const compact = !narrow && scrolledDown;
  // При активном поиске все страницы выдачи подгружаются автоматически одна
  // за другой, не дожидаясь прокрутки; наблюдатель прокрутки в этом режиме
  // не участвует (иначе два «движка» пагинации перескочили бы страницу).
  const searchActive = query !== "";
  const searchPending =
    searchActive && !searchBroken && !reachedEnd && page < totalPages;
  const canLoadMore = page < totalPages && !reachedEnd;

  // Число серий с озвучкой запрашивается один раз на тайтл (бэкенд кэширует
  // его на сутки): фильмы и анонсы пропускаем, уже известные id не повторяем.
  // Каждый посчитанный тайтл приходит ещё и событием catalog:dubbed — бейджи
  // появляются по мере готовности, не дожидаясь последнего ответа.
  const mergeDubCounts = useCallback(
    (counts: Record<string, number | undefined>) => {
      const next = { ...memoryDubCounts };
      let changed = false;
      for (const id of Object.keys(counts)) {
        const n = counts[id];
        if (n === undefined || next[id] === n) continue;
        next[id] = n;
        changed = true;
      }
      if (!changed) return;
      memoryDubCounts = next;
      setDubCounts(next);
    },
    [],
  );

  useEffect(
    () => on<Record<string, number>>("catalog:dubbed", mergeDubCounts),
    [mergeDubCounts],
  );

  // Дебаунс поиска: применяем введённое значение через ~400 мс после последней
  // клавиши, чтобы не дёргать сервер на каждый символ. Пробелы обрезаются:
  // хвостовой пробел не должен плодить новый запрос и ключ кэша.
  useEffect(() => {
    const t = setTimeout(() => setQuery(queryDraft.trim()), 400);
    return () => clearTimeout(t);
  }, [queryDraft]);

  // Запрос запоминается для возврата из карточки (только в памяти сессии).
  useEffect(() => {
    memoryQuery = query;
  }, [query]);

  const loadDubCounts = useCallback(
    (titles: Title[]) => {
      const ids = titles
        .filter((t) => t.kind !== "movie" && t.status !== "upcoming")
        .map((t) => t.id)
        .filter((id) => memoryDubCounts[id] === undefined);
      if (ids.length === 0) return;
      Catalog.DubbedEpisodes(ids)
        .then((counts) => {
          if (counts) mergeDubCounts(counts);
        })
        .catch(() => {});
    },
    [mergeDubCounts],
  );

  // Наблюдатель привязывается к текущему узлу-маркеру через callback-ref:
  // React пересоздаёт его при смене фильтров, и наблюдение за старым
  // (оторванным) узлом больше не срабатывает — прокрутка перестаёт грузить.
  const observerRef = useRef<IntersectionObserver | null>(null);
  const canLoadMoreRef = useRef(false);
  const pendingRef = useRef(false);
  const searchActiveRef = useRef(false);
  const searchBrokenRef = useRef(false);
  // Сколько страниц подгрузить вперёд сразу после первого показа.
  const prefetchRef = useRef(0);
  // Номер последней полностью загруженной страницы: при уходе со страницы
  // в память уходит она, а не страница в полёте (иначе возврат пропустит
  // её карточки, а следующий запрос ушёл бы ещё дальше).
  const loadedPageRef = useRef(0);
  canLoadMoreRef.current = canLoadMore;
  searchActiveRef.current = searchActive;
  searchBrokenRef.current = searchBroken;

  const attachSentinel = useCallback(
    (node: HTMLDivElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      if (!node) return;
      // Запас в три ряда карточек: следующая страница запрашивается, пока
      // пользователь ещё не дошёл до конца списка.
      const card = document.querySelector<HTMLElement>(".grid .poster");
      const rowH = (card?.offsetHeight ?? 300) + 20;
      const observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((e) => e.isIntersecting)) return;
          if (!canLoadMoreRef.current || pendingRef.current) return;
          // В режиме поиска страницы тянет автоцепочка; наблюдатель
          // включается, только если цепочка оборвалась ошибкой.
          if (searchActiveRef.current && !searchBrokenRef.current) return;
          pendingRef.current = true;
          setPage((p) => p + 1);
        },
        { rootMargin: `${Math.round(rowH * 3)}px` },
      );
      observer.observe(node);
      observerRef.current = observer;
    },
    [page, totalPages],
  );

  useEffect(() => () => observerRef.current?.disconnect(), []);

  // Ключ актуального запроса (фильтры + страница). Обновляется во время
  // рендера: старый ответ может разрешиться между коммитом и отменой
  // пассивного эффекта (микрозадача выполняется раньше cleanup), и без
  // этой проверки он успевал записать чужой список и снять loading —
  // чужие карточки мелькали на экране.
  const requestKeyRef = useRef("");

  const filterKey = useMemo(
    () =>
      JSON.stringify({
        countries,
        genre,
        yearFrom,
        yearTo,
        sort,
        blOnly,
        blTag,
        hideNoEpisodes,
        kind,
        query,
        bump,
      }),
    [
      countries,
      genre,
      yearFrom,
      yearTo,
      sort,
      blOnly,
      blTag,
      hideNoEpisodes,
      kind,
      query,
      bump,
    ],
  );

  useEffect(() => {
    Catalog.Genres(provider)
      .then((list) => setGenres(list ?? []))
      .catch(() => {});
    Catalog.Countries(provider)
      .then((list) => setCountryList(list ?? []))
      .catch(() => {});
    Catalog.Tags("romance", provider)
      .then((list) => {
        const tag = (list ?? []).find((t) =>
          /^(bl|бл|гей|boys.?love|yaoi)/i.test(t.name.trim()),
        );
        if (tag) {
          memoryBlTag = tag.id;
          setBlTag(tag.id);
        }
      })
      .catch(() => {});
    Catalog.Sorts(provider)
      .then((list) => {
        const opts = list ?? [];
        setSortOptions(opts);
        setSort((cur) => {
          if (opts.some((o) => o.id === cur)) return cur;
          return opts.find((o) => o.default)?.id ?? opts[0]?.id ?? cur;
        });
      })
      .catch(() => {});
  }, [bump]);

  // Once settings are loaded, apply the stored catalog filters (first time only).
  useEffect(() => {
    // Сохранённые фильтры существуют только для каталога дорам.
    if (provider !== "adrama") return;
    if (appliedRef.current || !settings) return;
    appliedRef.current = true;
    if (restoring) return; // живое состояние актуальнее сохранённого
    const stored = normalize(settings.catalogFilters);
    savedRef.current = stored;
    setSaved(stored);
    setCountries(stored.countries);
    setBlOnly(stored.blOnly);
    setHideNoEpisodes(stored.hideNoEpisodes);
    setGenre(stored.genre);
    setYearFrom(stored.yearFrom);
    setYearTo(stored.yearTo);
    setSort(stored.sort);
    setKind(stored.kind);
  }, [settings]);

  // Позиция прокрутки запоминается на лету: при размонтировании список уже
  // убран из DOM и браузер обнуляет scrollTop контейнера.
  useEffect(() => {
    const el = scroller();
    if (!el) return;
    const onScroll = () => {
      memoryScroll = el.scrollTop;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Схлопывание блока фильтров: следим за прокруткой .content. Гистерезис
  // (два порога) не даёт блоку переключаться от мелких колебаний scrollTop,
  // а отключённый anchoring (.catalog-page) убирает откат позиции при смене
  // высоты sticky-блока. Раскрываемся только у самого верха, на мобильном
  // схлопывания нет.
  useEffect(() => {
    const el = scroller();
    if (!el) return;
    // last — предыдущее состояние «схлопнут» (scrolledDown).
    let last = el.scrollTop >= COLLAPSE_AT;
    setScrolledDown(last);
    const onScroll = () => {
      const top = el.scrollTop;
      // Будучи схлопнутыми, раскрываемся только ниже EXPAND_AT; будучи
      // раскрытыми, схлопываемся только выше COLLAPSE_AT. Между порогами
      // состояние держится — именно это убирает моргание.
      const next = last ? top >= EXPAND_AT : top >= COLLAPSE_AT;
      if (next !== last) {
        last = next;
        setScrolledDown(next);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Список сохраняется на уходе со страницы, чтобы вернуться из карточки
  // без повторной загрузки первой страницы.
  useEffect(() => {
    return () => {
      // Пустой список не запоминаем: первая страница могла ещё не
      // загрузиться или запрос упал — иначе возврат навсегда покажет
      // «Ничего не найдено» без повторного запроса.
      if (itemsRef.current.length === 0) return;
      memoryItems = itemsRef.current;
      // В память уходит последняя полностью загруженная страница: список
      // содержит её карточки, и возврат с прокруткой продолжит с неё.
      memoryPage = loadedPageRef.current || memoryPage;
    };
  }, []);

  // Число страниц держится в памяти для восстановления.
  useEffect(() => {
    memoryTotalPages = totalPages;
  }, [totalPages]);

  useEffect(() => {
    const cur: StoredFilters = {
      countries,
      genre,
      yearFrom,
      yearTo,
      sort,
      blOnly,
      hideNoEpisodes,
      kind,
    };
    // Фильтры запоминаются всегда: без этого возврат из карточки теряет
    // выбранную страну и тип, и список грузится заново с первой страницы.
    memoryFilters = cur;
    if (JSON.stringify(cur) === JSON.stringify(savedRef.current)) return;
    // Чужой каталог в настройки не сохраняем: там живут фильтры дорам.
    if (provider !== "adrama") return;
    const t = setTimeout(() => {
      savedRef.current = cur;
      SettingsService.SaveCatalogFilters(cur).catch(() => {});
    }, 300);
    return () => clearTimeout(t);
  }, [countries, genre, yearFrom, yearTo, sort, blOnly, hideNoEpisodes, kind]);

  // Смена набора фильтров применяется прямо во время рендера: useEffect
  // выполняется уже после отрисовки, и старый список успевал мелькнуть на
  // экране — при смене страны с активным поиском на мгновение появлялись
  // карточки, которые должны быть скрыты новым фильтром. React принимает
  // обновление состояния во время рендера того же компонента и сразу
  // перерисовывает его, не показывая промежуточный кадр.
  const [listKey, setListKey] = useState(filterKey);
  if (listKey !== filterKey) {
    setListKey(filterKey);
    setPage(1);
    setItems([]);
    setReachedEnd(false);
    setSearchBroken(false);
    setLoading(true);
    // Черновик поиска мог ещё не пройти дебаунс: применяем его сразу,
    // иначе запрос уйдёт со старым query и список мелькёт без фильтра
    // поиска, пока дебаунс не примениет новый.
    const trimmed = queryDraft.trim();
    if (trimmed !== query) setQuery(trimmed);
  }
  requestKeyRef.current = `${filterKey}|${page}`;

  // Побочные эффекты сброса — после отрисовки: прокрутка наверх и служебные
  // ref. При первом рендере ключ совпадает с filterKey — сбрасывать нечего.
  const prevListKeyRef = useRef(filterKey);
  useEffect(() => {
    if (prevListKeyRef.current === filterKey) return;
    prevListKeyRef.current = filterKey;
    itemsRef.current = [];
    pendingRef.current = false;
    prefetchRef.current = 0;
    loadedPageRef.current = 0;
    // Новый список начинается с начала — прокрутка возвращается наверх.
    scrollTo(0, true);
  }, [filterKey]);

  // Текущая страница держится в памяти для восстановления.
  useEffect(() => {
    if (memoryFilters) memoryPage = page;
  }, [page]);

  useEffect(() => {
    // при возврате из карточки список уже в памяти — только возвращаем скролл
    if (skipRestoreRef.current && page === memoryPage) {
      skipRestoreRef.current = false;
      const y = restoreScrollRef.current;
      if (y) {
        requestAnimationFrame(() => scrollTo(y, true));
        setTimeout(() => scrollTo(y, true), 60);
      }
      restoreScrollRef.current = null;
      setLoading(false);
      // Поиск мог не успеть загрузить все страницы до ухода с экрана.
      if (searchPending) setPage((p) => p + 1);
      return;
    }
    skipRestoreRef.current = false;
    let alive = true;
    const myKey = `${filterKey}|${page}`;
    // Ответ принимается, только если эффект не отменён И ключ запроса не
    // сменился с момента отправки: иначе старый ответ, разрешившийся до
    // cleanup, записал бы чужой список.
    const current = () => alive && requestKeyRef.current === myKey;
    const first = page === 1;
    if (first) setLoading(true);
    else setLoadingMore(true);
    Catalog.Discover({
      countries,
      genres: genre ? [genre] : [],
      tags: blOnly && blTag ? [blTag] : [],
      yearFrom: Number(yearFrom) || 0,
      yearTo: Number(yearTo) || 0,
      sort,
      page,
      query,
      includeAdult: settings?.includeAdult ?? true,
      kind,
      provider,
    })
      .then((result) => {
        if (!current()) return;
        const rows = (result.items ?? []).filter(
          // фильмы приходят без счётчика серий, но части у них есть
          (t) =>
            !(hideNoEpisodes && t.kind !== "movie" && (t.episodes ?? 0) <= 0),
        );
        let exhausted = false;
        if (first) {
          itemsRef.current = rows;
          setItems(rows);
          preloadPosters(rows);
          exhausted = rows.length === 0;
          setReachedEnd(exhausted);
        } else {
          const seen = new Set(itemsRef.current.map((t) => t.id));
          const added = rows.filter((t) => !seen.has(t.id));
          if (added.length === 0) {
            exhausted = true;
            setReachedEnd(true);
          } else {
            itemsRef.current = [...itemsRef.current, ...added];
            setItems(itemsRef.current);
            preloadPosters(added);
          }
        }
        loadedPageRef.current = page;
        const total = result.totalPages || 1;
        setTotalPages(total);
        setError(undefined);
        // Счётчики озвучки запрашиваем только для дорам.
        if (provider === "adrama") loadDubCounts(rows);
        // Поиск показывает все результаты сразу: следующая страница
        // подгружается автоматически, не дожидаясь прокрутки.
        if (searchActive && !exhausted && page < total) {
          setPage((p) => p + 1);
        }
        // Без поиска: после первого показа сразу подгружаем ещё две
        // страницы — к прокрутке у пользователя уже есть запас карточек.
        if (first && !searchActive) prefetchRef.current = 2;
        if (
          !searchActive &&
          prefetchRef.current > 0 &&
          !exhausted &&
          page < total
        ) {
          prefetchRef.current--;
          setPage((p) => p + 1);
        }
      })
      .catch((err) => {
        if (!current()) return;
        setError(errorText(err));
        // Обрыв цепочки поиска: дальше страницы подгружаются прокруткой.
        if (searchActive) setSearchBroken(true);
      })
      .finally(() => {
        if (!current()) return;
        setLoading(false);
        setLoadingMore(false);
        // Страница загружена — можно запрашивать следующую.
        pendingRef.current = false;
      });
    return () => {
      alive = false;
    };
  }, [filterKey, page]);

  const toggleCountry = (name: string) => {
    setCountries((prev) =>
      prev.includes(name) ? prev.filter((c) => c !== name) : [...prev, name],
    );
  };

  // «Обновить» сбрасывает серверный кэш листингов и перезагружает список:
  // следующий Discover идёт в сеть и забирает дорамы, добавленные после
  // заполнения кэша.
  const refreshCatalog = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError(undefined);
    try {
      await Catalog.Refresh();
      memoryItems = null;
      memoryPage = 1;
      memoryScroll = 0;
      memoryDubCounts = {};
      setDubCounts({});
      skipRestoreRef.current = false;
      restoreScrollRef.current = null;
      itemsRef.current = [];
      setItems([]);
      setTotalPages(1);
      setReachedEnd(false);
      pendingRef.current = false;
      setLoading(true);
      await refresh();
    } catch (err) {
      setError(errorText(err));
      setLoading(false);
    } finally {
      setRefreshing(false);
    }
  }, [refreshing, refresh]);

  // Кнопка «Фильтры · N» в компактном режиме: плавно прокручивает список наверх.
  // По прокрутке блок свернётся обратно в полный — отдельное состояние не нужно.
  const scrollToTopSmooth = useCallback(() => {
    const el = scroller();
    if (el) el.scrollTo({ top: 0, behavior: "smooth" });
    else window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  // «Сбросить» очищает и фильтры, и поиск; фокус возвращаем в поле поиска.
  const resetFilters = useCallback(() => {
    setCountries([]);
    setBlOnly(false);
    setHideNoEpisodes(false);
    setGenre(0);
    setYearFrom("");
    setYearTo("");
    setSort("date_updated");
    setKind("");
    setQueryDraft("");
    setQuery("");
    searchInputRef.current?.focus();
  }, []);

  const activeFilters =
    countries.length +
    (genre ? 1 : 0) +
    (yearFrom ? 1 : 0) +
    (yearTo ? 1 : 0) +
    (blOnly ? 1 : 0) +
    (hideNoEpisodes ? 1 : 0) +
    (kind ? 1 : 0) +
    (sort && sort !== "date_updated" ? 1 : 0) +
    // Непустой поиск тоже считается активным фильтром; пустой — нет.
    (query.trim() ? 1 : 0);

  return (
    <div className="page catalog-page">
      <div className={`catalog-filters${compact ? " compact" : ""}`}>
        <div className="catalog-search-bar">
          <SearchBox
            value={queryDraft}
            onChange={setQueryDraft}
            inputRef={searchInputRef}
          />
          {compact ? (
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={scrollToTopSmooth}
                title="Показать фильтры"
              >
                <Icon name="list" size={15} /> Фильтры
                {activeFilters > 0 ? ` · ${activeFilters}` : ""}
              </button>
              <select
                className="select"
                value={sort}
                onChange={(e) => setSort(e.target.value)}
                aria-label="Сортировка"
                title="Сортировка"
              >
                {sortOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <button
            type="button"
            className="btn ghost filters-toggle"
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <Icon name="list" size={15} /> Фильтры
            {activeFilters > 0 ? ` · ${activeFilters}` : ""}
            <span
              className={
                filtersOpen ? "filters-chevron open" : "filters-chevron"
              }
            >
              <Icon name="chevronDown" size={14} />
            </span>
          </button>
        </div>

        <div
          className={`filters-collapse${
            compact || (narrow && !filtersOpen) ? " collapsed" : ""
          }`}
        >
          <div className="filters-collapse-inner">
            <div className="panel">
              <div className="filters">
                <div>
                  <div className="label" style={{ marginBottom: 8 }}>
                    Страны
                  </div>
                  <div className="chips">
                    {countryList.map((c) => (
                      <button
                        key={c.id}
                        className={`chip${countries.includes(c.name) ? " active" : ""}`}
                        onClick={() => toggleCountry(c.name)}
                      >
                        {c.name}
                      </button>
                    ))}
                    {blTag ? (
                      <button
                        className={`chip${blOnly ? " active" : ""}`}
                        onClick={() => setBlOnly((v) => !v)}
                        title="Гей-романтика (тег BL)"
                      >
                        BL
                      </button>
                    ) : null}
                    <button
                      className={`chip${hideNoEpisodes ? " active" : ""}`}
                      onClick={() => setHideNoEpisodes((v) => !v)}
                      title="Скрывать тайтлы без вышедших серий"
                    >
                      С сериями
                    </button>
                  </div>
                </div>
                <div className="inline" style={{ gap: 14 }}>
                  <div className="field" style={{ minWidth: 140 }}>
                    <span>Тип</span>
                    <select
                      className="select"
                      value={kind}
                      onChange={(e) => setKind(e.target.value)}
                    >
                      <option value="">Всё</option>
                      <option value="series">Сериалы</option>
                      <option value="movie">Фильмы</option>
                    </select>
                  </div>
                  <div className="field" style={{ minWidth: 190 }}>
                    <span>Жанр</span>
                    <select
                      className="select"
                      value={genre}
                      onChange={(e) => setGenre(Number(e.target.value))}
                    >
                      <option value={0}>Все жанры</option>
                      {genres.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field" style={{ width: 110 }}>
                    <span>Год с</span>
                    <YearField
                      label="Год с"
                      value={yearFrom}
                      onChange={setYearFrom}
                      max={Number(yearTo) || undefined}
                    />
                  </div>
                  <div className="field" style={{ width: 110 }}>
                    <span>Год по</span>
                    <YearField
                      label="Год по"
                      value={yearTo}
                      onChange={setYearTo}
                      min={Number(yearFrom) || undefined}
                    />
                  </div>
                  <div className="field" style={{ minWidth: 200 }}>
                    <span>Сортировка</span>
                    <select
                      className="select"
                      value={sort}
                      onChange={(e) => setSort(e.target.value)}
                    >
                      {sortOptions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <button
                    className="btn ghost"
                    style={{ marginTop: 18 }}
                    onClick={resetFilters}
                  >
                    <Icon name="refresh" size={14} /> Сбросить
                  </button>
                  <button
                    className="btn ghost"
                    style={{ marginTop: 18 }}
                    onClick={refreshCatalog}
                    disabled={refreshing}
                    title="Проверить новые дорамы на сервере"
                  >
                    <span className={refreshing ? "icon-spin" : undefined}>
                      <Icon name="refresh" size={14} />
                    </span>{" "}
                    {refreshing ? "Обновляем…" : "Обновить"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {error ? <ErrorBox text={error} /> : null}

      {loading ? (
        <SkeletonGrid />
      ) : items.length === 0 ? (
        <Empty
          title="Ничего не найдено"
          hint="Ослабьте фильтры или смените страну."
        />
      ) : (
        <>
          <div className="grid">
            {items.map((t) => (
              <Poster
                key={t.id}
                title={t}
                dubbed={dubCounts[t.id]}
                onClick={() => navigate(`/title/${encodeURIComponent(t.id)}`)}
              />
            ))}
          </div>
          {loadingMore || searchPending ? <LoadMoreSkeleton /> : null}
          <div
            className="inline"
            style={{ justifyContent: "center", marginTop: 28 }}
            ref={attachSentinel}
          >
            {loadingMore || searchPending ? (
              <span className="load-more-progress">Загружаем ещё серии…</span>
            ) : canLoadMore ? (
              <span className="subtle">
                Прокрутите вниз — следующие серии подгрузятся автоматически
              </span>
            ) : (
              <span className="subtle">
                Это все результаты по выбранным фильтрам
              </span>
            )}
          </div>
        </>
      )}

      <ScrollToTop pages={2} />
    </div>
  );
}

// Заглушка дозагрузки: строка skeleton-карточек на всю ширину сетки, пока
// грузится следующая страница. Убирает пустое место под списком: новые
// карточки встают сразу за заглушками без скачка сетки.
function LoadMoreSkeleton() {
  const [cols, setCols] = useState(8);
  useEffect(() => {
    const update = () => {
      const content = document.querySelector<HTMLElement>(".content");
      setCols(gridColumns(content?.clientWidth ?? window.innerWidth));
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return (
    <div className="grid" style={{ marginTop: 20 }}>
      {Array.from({ length: cols }, (_, i) => (
        <SkeletonCard key={i} />
      ))}
    </div>
  );
}

function YearField({
  label,
  value,
  onChange,
  min,
  max,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  min?: number;
  max?: number;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const targetRef = useRef<HTMLButtonElement | null>(null);
  const currentYear = new Date().getFullYear();
  const target = Number(value) || currentYear;
  const years = useMemo(() => {
    const list: number[] = [];
    for (let y = currentYear + 1; y >= 1960; y--) list.push(y);
    return list;
  }, [currentYear]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const pop = popRef.current;
    const node = targetRef.current;
    if (!pop || !node) return;
    pop.scrollTop =
      node.offsetTop - pop.clientHeight / 2 + node.offsetHeight / 2;
  }, [open]);

  return (
    <div className="year-field" ref={rootRef}>
      <button
        type="button"
        className="input year-trigger"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={value ? undefined : "subtle"}>{value || "Любой"}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open ? (
        <div className="year-pop" ref={popRef}>
          <button
            type="button"
            className={`year-any${value ? "" : " selected"}`}
            onClick={() => {
              onChange("");
              setOpen(false);
            }}
          >
            Любой
          </button>
          <div className="year-grid">
            {years.map((y) => {
              const disabled =
                (min !== undefined && y < min) ||
                (max !== undefined && y > max);
              return (
                <button
                  key={y}
                  type="button"
                  ref={y === target ? targetRef : undefined}
                  className={`year-cell${value === String(y) ? " selected" : ""}`}
                  disabled={disabled}
                  onClick={() => {
                    onChange(String(y));
                    setOpen(false);
                  }}
                >
                  {y}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}

// Поле поиска каталога: оформление как у .input, с иконкой лупы и кнопкой
// очистки. Значение контролируется родителем (черновик с дебаунсом).
function SearchBox({
  value,
  onChange,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  inputRef: RefObject<HTMLInputElement>;
}) {
  return (
    <div className="catalog-search">
      <Icon name="search" size={15} />
      <input
        ref={inputRef}
        type="text"
        placeholder="Название дорамы"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {value ? (
        <button
          type="button"
          className="btn icon ghost small"
          onClick={() => onChange("")}
          aria-label="Очистить поиск"
        >
          <Icon name="close" size={14} />
        </button>
      ) : null}
    </div>
  );
}
