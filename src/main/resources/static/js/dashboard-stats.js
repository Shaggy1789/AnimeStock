/**
 * Estadisticas historicas del dashboard.
 * Consulta /api/reports?from&to, calcula KPIs y series, y guarda snapshots
 * en IndexedDB para poder mostrarlos sin conexion.
 *
 * No modifica ventas, caja ni el backend. Solo lee reportes.
 */

(function (global) {
  'use strict';

  const MONTHS_SHORT = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const MONTHS_LONG = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ];

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function dateOnly(year, month, day) {
    return String(year) + '-' + pad2(month) + '-' + pad2(day);
  }

  function isValidDateOnly(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return false;
    const parts = String(value).split('-');
    const y = Number(parts[0]);
    const m = Number(parts[1]);
    const d = Number(parts[2]);
    const date = new Date(y, m - 1, d);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
  }

  function lastDayOfMonth(year, month) {
    return new Date(year, month, 0).getDate();
  }

  /**
   * Construye el periodo a consultar.
   * input: { mode: 'year', year } | { mode: 'month', year, month } |
   *        { mode: 'range', from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' }
   */
  function buildPeriod(input) {
    const opts = input || {};
    const mode = opts.mode || 'year';

    if (mode === 'year') {
      const year = Number(opts.year);
      if (!Number.isInteger(year) || year < 1900 || year > 2200) {
        throw new Error('Ingresá un año válido entre 1900 y 2200.');
      }
      return {
        mode: 'year',
        key: 'year-' + year,
        year: year,
        fromDay: dateOnly(year, 1, 1),
        toDay: dateOnly(year, 12, 31),
        from: dateOnly(year, 1, 1) + 'T00:00:00',
        to: dateOnly(year, 12, 31) + 'T23:59:59',
        bucket: 'month',
        label: 'Año ' + year
      };
    }

    if (mode === 'month') {
      const year = Number(opts.year);
      const month = Number(opts.month);
      if (!Number.isInteger(year) || year < 1900 || year > 2200) {
        throw new Error('Ingresá un año válido entre 1900 y 2200.');
      }
      if (!Number.isInteger(month) || month < 1 || month > 12) {
        throw new Error('Seleccioná un mes válido.');
      }
      const last = lastDayOfMonth(year, month);
      return {
        mode: 'month',
        key: 'month-' + year + '-' + pad2(month),
        year: year,
        month: month,
        fromDay: dateOnly(year, month, 1),
        toDay: dateOnly(year, month, last),
        from: dateOnly(year, month, 1) + 'T00:00:00',
        to: dateOnly(year, month, last) + 'T23:59:59',
        bucket: 'day',
        label: MONTHS_LONG[month - 1] + ' ' + year
      };
    }

    if (mode === 'range') {
      const fromDay = String(opts.from || '');
      const toDay = String(opts.to || '');
      if (!isValidDateOnly(fromDay) || !isValidDateOnly(toDay)) {
        throw new Error('Ingresá fechas válidas (desde y hasta).');
      }
      if (fromDay > toDay) {
        throw new Error('La fecha "desde" no puede ser posterior a "hasta".');
      }
      const fromDate = new Date(fromDay + 'T00:00:00');
      const toDate = new Date(toDay + 'T00:00:00');
      const days = Math.round((toDate - fromDate) / 86400000) + 1;
      return {
        mode: 'range',
        key: 'range-' + fromDay + '_' + toDay,
        fromDay: fromDay,
        toDay: toDay,
        from: fromDay + 'T00:00:00',
        to: toDay + 'T23:59:59',
        bucket: days <= 31 ? 'day' : 'month',
        label: fromDay + ' a ' + toDay
      };
    }

    throw new Error('Período no válido.');
  }

  function parseSoldAt(value) {
    if (!value) return null;
    const date = new Date(value);
    if (!isNaN(date.getTime())) return date;
    const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!match) return null;
    const fallback = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    return isNaN(fallback.getTime()) ? null : fallback;
  }

  function isCountedSale(sale) {
    if (!sale) return false;
    const status = String(sale.status || '').toUpperCase();
    // Mismo criterio de ingresos que /api/reports.
    return status !== 'PENDIENTE' && status !== 'ANULADO';
  }

  function centsEqual(a, b) {
    return Math.round(Number(a || 0) * 100) === Math.round(Number(b || 0) * 100);
  }

  function monthKey(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1);
  }

  function dayKey(date) {
    return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
  }

  function buildSeries(period, buckets) {
    const series = [];

    if (period.bucket === 'day') {
      const start = new Date(period.fromDay + 'T00:00:00');
      const end = new Date(period.toDay + 'T23:59:59');
      const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
      while (cursor <= end) {
        const label = period.mode === 'month'
          ? String(cursor.getDate())
          : cursor.getDate() + '/' + (cursor.getMonth() + 1);
        series.push({ label: label, value: buckets[dayKey(cursor)] || 0 });
        cursor.setDate(cursor.getDate() + 1);
      }
      return series;
    }

    const start = new Date(period.fromDay + 'T00:00:00');
    const end = new Date(period.toDay + 'T23:59:59');
    const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
    while (cursor <= end) {
      series.push({
        label: MONTHS_SHORT[cursor.getMonth()] + ' ' + String(cursor.getFullYear()).slice(-2),
        value: buckets[monthKey(cursor)] || 0
      });
      cursor.setMonth(cursor.getMonth() + 1);
    }
    return series;
  }

  /**
   * Calcula KPIs y serie a partir de una respuesta de /api/reports.
   * Verifica que la suma de ventas incluidas coincida con kpis.revenue.
   * Si no coincide, o hay duplicados/fechas invalidas, complete = false.
   */
  function buildStats(data, period) {
    if (!data || typeof data !== 'object') {
      throw new Error('Respuesta de reportes inválida.');
    }
    if (!Array.isArray(data.sales)) {
      throw new Error('La respuesta de reportes no incluye la lista de ventas.');
    }

    const kpis = data.kpis || {};
    const revenueBackend = Number(kpis.revenue);
    const revenueKpi = isFinite(revenueBackend) ? revenueBackend : 0;

    const unique = new Map();
    let duplicates = 0;
    let invalidSales = 0;

    data.sales.forEach(function (sale, index) {
      if (!isCountedSale(sale)) return;
      const total = Number(sale.total);
      if (!isFinite(total)) {
        invalidSales++;
        return;
      }
      const id = sale.id !== undefined && sale.id !== null
        ? 'id:' + sale.id
        : (sale.receiptNumber ? 'receipt:' + sale.receiptNumber : 'index:' + index);
      if (unique.has(id)) {
        duplicates++;
        return;
      }
      unique.set(id, { sale: sale, total: total });
    });

    const counted = Array.from(unique.values());
    const revenueSales = counted.reduce(function (sum, entry) { return sum + entry.total; }, 0);

    const rangeStart = new Date(period.fromDay + 'T00:00:00');
    const rangeEnd = new Date(period.toDay + 'T23:59:59');
    const buckets = {};
    let missingDates = 0;
    let outsideRange = 0;

    counted.forEach(function (entry) {
      const date = parseSoldAt(entry.sale.soldAt || entry.sale.date);
      if (!date) {
        missingDates++;
        return;
      }
      if (date < rangeStart || date > rangeEnd) {
        outsideRange++;
        return;
      }
      const key = period.bucket === 'day' ? dayKey(date) : monthKey(date);
      buckets[key] = (buckets[key] || 0) + entry.total;
    });

    const issues = [];
    if (!centsEqual(revenueSales, revenueKpi)) {
      issues.push('La suma de las ventas no coincide con kpis.revenue.');
    }
    if (duplicates > 0) {
      issues.push('Se detectaron ' + duplicates + ' ventas duplicadas.');
    }
    if (invalidSales > 0) {
      issues.push('Hay ' + invalidSales + ' ventas sin total válido.');
    }
    if (missingDates > 0) {
      issues.push('Hay ' + missingDates + ' ventas sin fecha válida.');
    }
    if (outsideRange > 0) {
      issues.push('Hay ' + outsideRange + ' ventas fuera del rango solicitado.');
    }

    const salesCount = counted.length;
    const revenue = revenueKpi;
    const avgTicket = salesCount > 0 ? revenue / salesCount : 0;
    const profitValue = Number(kpis.profit);

    return {
      revenue: revenue,
      profit: isFinite(profitValue) ? profitValue : 0,
      avgTicket: avgTicket,
      salesCount: salesCount,
      series: buildSeries(period, buckets),
      complete: issues.length === 0,
      issues: issues,
      revenueFromSales: revenueSales
    };
  }

  function toSnapshot(period, stats) {
    return {
      key: period.key,
      type: period.mode,
      from: period.from,
      to: period.to,
      fromDay: period.fromDay,
      toDay: period.toDay,
      label: period.label,
      bucket: period.bucket,
      revenue: stats.revenue,
      profit: stats.profit,
      avgTicket: stats.avgTicket,
      salesCount: stats.salesCount,
      series: stats.series,
      complete: stats.complete,
      issues: stats.issues
    };
  }

  const calc = {
    buildPeriod: buildPeriod,
    buildStats: buildStats,
    toSnapshot: toSnapshot,
    parseSoldAt: parseSoldAt,
    isCountedSale: isCountedSale
  };

  global.AnimeStockStatsCalc = calc;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = calc;
  }

  // En Node (pruebas) no hay DOM: solo se exportan las funciones puras.
  if (typeof document === 'undefined') return;

  function $(selector, scope) {
    return (scope || document).querySelector(selector);
  }

  const els = {
    section: $('#statsSection'),
    mode: $('#statsMode'),
    yearField: $('#statsYearField'),
    year: $('#statsYear'),
    monthField: $('#statsMonthField'),
    month: $('#statsMonth'),
    fromField: $('#statsFromField'),
    from: $('#statsFrom'),
    toField: $('#statsToField'),
    to: $('#statsTo'),
    query: $('#statsQuery'),
    status: $('#statsStatus'),
    kpis: $('#statsKpis'),
    chart: $('#statsChart'),
    subtitle: $('#statsSubtitle'),
    empty: $('#statsEmpty')
  };

  if (!els.mode || !els.query) return;

  function selectedYear() {
    return Number(els.year ? els.year.value : 0);
  }

  function readForm() {
    return {
      mode: els.mode.value,
      year: selectedYear(),
      month: Number(els.month ? els.month.value : 0),
      from: els.from ? els.from.value : '',
      to: els.to ? els.to.value : ''
    };
  }

  function syncModeFields() {
    const mode = els.mode.value;
    const showYear = mode === 'year' || mode === 'month';
    if (els.yearField) els.yearField.hidden = !showYear;
    if (els.monthField) els.monthField.hidden = mode !== 'month';
    if (els.fromField) els.fromField.hidden = mode !== 'range';
    if (els.toField) els.toField.hidden = mode !== 'range';
  }

  function setStatus(message, busy) {
    if (!els.status) return;
    els.status.textContent = message || '';
    els.status.hidden = !message;
    els.status.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (els.section) els.section.setAttribute('aria-busy', busy ? 'true' : 'false');
    if (els.query) els.query.disabled = !!busy;
  }

  function formatMoney(value) {
    if (global.AnimeStockUI && typeof global.AnimeStockUI.formatCurrency === 'function') {
      return global.AnimeStockUI.formatCurrency(value);
    }
    return '$' + Math.round(Number(value) || 0);
  }

  function formatNumber(value) {
    return new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 }).format(Number(value) || 0);
  }

  function formatDateTime(value) {
    const date = value ? new Date(value) : null;
    if (!date || isNaN(date.getTime())) return 'sin fecha';
    return date.toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' });
  }

  function clearStats() {
    if (els.kpis) {
      els.kpis.textContent = '';
      els.kpis.hidden = true;
    }
    if (els.chart) {
      els.chart.textContent = '';
      els.chart.hidden = true;
    }
    if (els.empty) els.empty.hidden = false;
    if (els.subtitle) els.subtitle.textContent = 'Sin datos guardados para el período seleccionado.';
  }

  function renderStats(snapshot, source) {
    const sourceLabel = source === 'cache' ? 'Datos guardados' : 'Datos en línea';
    if (els.kpis) {
      els.kpis.hidden = false;
      const cards = [
        {
          icon: '💵',
          label: 'Ingresos',
          value: formatMoney(snapshot.revenue),
          sub: sourceLabel,
          tone: source === 'cache' ? 'warn' : 'ok'
        },
        {
          icon: '🧾',
          label: 'Cantidad de ventas',
          value: formatNumber(snapshot.salesCount),
          sub: 'Sin pendientes ni anuladas',
          tone: 'neutral'
        },
        {
          icon: '📈',
          label: 'Ticket promedio',
          value: formatMoney(snapshot.avgTicket),
          sub: 'Ingresos / ventas',
          tone: 'neutral'
        }
      ];
      if (global.AnimeStockUI && typeof global.AnimeStockUI.renderMiniKpis === 'function') {
        global.AnimeStockUI.renderMiniKpis(els.kpis, cards);
      }
    }

    if (els.chart) {
      els.chart.hidden = false;
      els.chart.textContent = '';
      if (global.AnimeStockCharts && Array.isArray(snapshot.series) && snapshot.series.length) {
        global.AnimeStockCharts.areaChart(els.chart, snapshot.series, {
          ariaLabel: 'Evolución de ingresos del período'
        });
      }
    }

    if (els.empty) els.empty.hidden = true;
    if (els.subtitle) {
      els.subtitle.textContent = (snapshot.label || 'Período') + ' · ' + sourceLabel;
    }
  }

  async function loadFromCache(period) {
    if (!global.AnimeStockIDB || typeof global.AnimeStockIDB.getStatsSnapshot !== 'function') {
      return null;
    }
    try {
      return await global.AnimeStockIDB.getStatsSnapshot(period.key);
    } catch (error) {
      console.error('[AnimeStock] No se pudo leer el histórico:', error);
      return null;
    }
  }

  async function saveSnapshot(snapshot) {
    if (!global.AnimeStockIDB || typeof global.AnimeStockIDB.putStatsSnapshot !== 'function') {
      return null;
    }
    const savedAt = new Date().toISOString();
    try {
      await global.AnimeStockIDB.putStatsSnapshot(Object.assign({}, snapshot, { fetchedAt: savedAt }));
      return savedAt;
    } catch (error) {
      console.error('[AnimeStock] No se pudo guardar el histórico:', error);
      return null;
    }
  }

  async function query() {
    let period;
    try {
      period = buildPeriod(readForm());
    } catch (error) {
      setStatus(error.message, false);
      return;
    }

    setStatus('Consultando ' + period.label + '…', true);

    try {
      if (!global.AnimeStockData || typeof global.AnimeStockData.fetchReports !== 'function') {
        throw new Error('El cliente de reportes no está disponible.');
      }
      const data = await global.AnimeStockData.fetchReports({ from: period.from, to: period.to });
      const stats = buildStats(data, period);
      const snapshot = toSnapshot(period, stats);

      if (stats.complete) {
        const savedAt = await saveSnapshot(snapshot);
        renderStats(snapshot, 'live');
        if (savedAt) {
          setStatus('Actualizado: ' + formatDateTime(savedAt) + '. Guardado para consultar sin conexión.', false);
        } else {
          setStatus('Actualizado, pero no se pudo guardar para consultar sin conexión.', false);
        }
      } else {
        renderStats(snapshot, 'live');
        setStatus(
          'Datos recibidos, pero no verificados: ' + stats.issues.join(' ') +
          ' No se guardaron como histórico.',
          false
        );
      }
    } catch (error) {
      console.error('[AnimeStock] No se pudieron cargar las estadísticas:', error);
      const cached = await loadFromCache(period);
      if (cached) {
        renderStats(cached, 'cache');
        setStatus(
          (navigator.onLine ? 'No se pudo actualizar. ' : 'Sin conexión. ') +
          'Mostrando datos guardados. Última actualización: ' + formatDateTime(cached.updatedAt) + '.',
          false
        );
      } else {
        clearStats();
        setStatus(
          navigator.onLine
            ? 'No se pudieron cargar las estadísticas. Revisá la conexión e intentá de nuevo.'
            : 'Sin conexión y sin datos guardados para este período. Conectate y consultalo para guardarlo.',
          false
        );
      }
    }
  }

  function init() {
    if (els.month && !els.month.options.length) {
      MONTHS_LONG.forEach(function (name, index) {
        const option = document.createElement('option');
        option.value = String(index + 1);
        option.textContent = name;
        els.month.appendChild(option);
      });
    }

    const now = new Date();
    if (els.year && !els.year.value) els.year.value = String(now.getFullYear());
    if (els.month && !els.month.value) els.month.value = String(now.getMonth() + 1);
    if (els.from && !els.from.value) {
      els.from.value = dateOnly(now.getFullYear(), now.getMonth() + 1, 1);
    }
    if (els.to && !els.to.value) {
      els.to.value = dateOnly(now.getFullYear(), now.getMonth() + 1, now.getDate());
    }

    syncModeFields();

    els.mode.addEventListener('change', syncModeFields);
    els.query.addEventListener('click', function () { query(); });
    [els.year, els.month, els.from, els.to].forEach(function (input) {
      if (!input) return;
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          query();
        }
      });
    });

    query();
  }

  global.AnimeStockDashboardStats = {
    init: init,
    query: query,
    buildPeriod: buildPeriod,
    buildStats: buildStats,
    toSnapshot: toSnapshot
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})(typeof window !== 'undefined' ? window : globalThis);
