
    const STORAGE_KEY = 'pattern-match-datasets-v2';
    const PROJECTED_DAYS = 365;
    const MIN_FUTURE_DAYS = 45;
    const MAX_CONFIGS_TO_KEEP = 60;
    const MAX_CANDIDATES_PER_LENGTH = 6;
    const ANALYSIS_HORIZON_DAYS = 365;
    const SIGNAL_INTENSITY_GRID = Array.from({ length: 101 }, (_, i) => i);

    const AUTO_SWEEP = {
      latestWindows: [45, 60, 90, 120, 180],
      minPatternLengths: [5, 7, 10, 14],
      maxPatternCaps: [30, 60, 90, 140],
      topKs: [6, 10, 14],
      overlapThresholds: [82, 88, 94],
    };

    let uploadedDataset = null;
    let activeDataset = null;
    let chartInstance = null;
    let lastAnalysisResult = null;
    let selectedViewDays = 365;

    function parseCsvLine(line) {
      const out = [];
      let current = '';
      let inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            current += '"';
            i++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (ch === ',' && !inQuotes) {
          out.push(current.trim());
          current = '';
        } else {
          current += ch;
        }
      }
      out.push(current.trim());
      return out;
    }

    function parseDateToIso(value) {
      const raw = String(value || '').trim();
      if (!raw) return null;

      const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (isoMatch) return raw;

      const slashMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (slashMatch) {
        const month = slashMatch[1].padStart(2, '0');
        const day = slashMatch[2].padStart(2, '0');
        const year = slashMatch[3];
        return `${year}-${month}-${day}`;
      }

      const asDate = new Date(raw);
      if (!Number.isNaN(asDate.getTime())) {
        const year = asDate.getFullYear();
        const month = String(asDate.getMonth() + 1).padStart(2, '0');
        const day = String(asDate.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
      }

      return null;
    }

    function formatIsoDate(iso) {
      if (!iso) return '-';
      const [y, m, d] = iso.split('-').map(Number);
      const dt = new Date(y, m - 1, d);
      return dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    }

    function addDaysIso(iso, days) {
      const [y, m, d] = iso.split('-').map(Number);
      const dt = new Date(y, m - 1, d);
      dt.setDate(dt.getDate() + days);
      const year = dt.getFullYear();
      const month = String(dt.getMonth() + 1).padStart(2, '0');
      const day = String(dt.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }

    function clamp(value, min, max) {
      return Math.max(min, Math.min(max, value));
    }

    function clamp01(value) {
      return clamp(value, 0, 1);
    }

    function mean(arr) {
      if (!arr.length) return 0;
      let sum = 0;
      for (const v of arr) sum += v;
      return sum / arr.length;
    }

    function std(arr) {
      if (arr.length < 2) return 0;
      const m = mean(arr);
      let sumSq = 0;
      for (const v of arr) {
        const d = v - m;
        sumSq += d * d;
      }
      return Math.sqrt(sumSq / arr.length);
    }

    function correlation(a, b) {
      const n = Math.min(a.length, b.length);
      if (n < 2) return 0;
      const aSlice = a.slice(0, n);
      const bSlice = b.slice(0, n);
      const meanA = mean(aSlice);
      const meanB = mean(bSlice);
      let num = 0;
      let denA = 0;
      let denB = 0;
      for (let i = 0; i < n; i++) {
        const da = aSlice[i] - meanA;
        const db = bSlice[i] - meanB;
        num += da * db;
        denA += da * da;
        denB += db * db;
      }
      if (!denA || !denB) return 0;
      return num / Math.sqrt(denA * denB);
    }

    function firstDiff(arr) {
      const out = [];
      for (let i = 1; i < arr.length; i++) out.push(arr[i] - arr[i - 1]);
      return out;
    }

    function secondDiff(arr) {
      return firstDiff(firstDiff(arr));
    }

    function normalizeToFirst(arr) {
      if (!arr.length) return [];
      const first = arr[0] || 1;
      if (first === 0) return arr.map(() => 0);
      return arr.map(v => v / first);
    }

    function zNormalize(arr) {
      if (!arr.length) return [];
      const m = mean(arr);
      const s = std(arr);
      if (!s) return arr.map(() => 0);
      return arr.map(v => (v - m) / s);
    }

    function safeLogReturn(a, b) {
      if (!(a > 0) || !(b > 0)) return 0;
      return Math.log(b / a);
    }

    function logReturns(arr) {
      const out = [];
      for (let i = 1; i < arr.length; i++) out.push(safeLogReturn(arr[i - 1], arr[i]));
      return out;
    }

    function meanAbsError(a, b) {
      const n = Math.min(a.length, b.length);
      if (!n) return 0;
      let sum = 0;
      for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
      return sum / n;
    }

    function classifyTurningPoint(series, i) {
      if (i <= 0 || i >= series.length - 1) return 0;
      const left = series[i] - series[i - 1];
      const right = series[i + 1] - series[i];
      const eps = 1e-9;
      if (left < -eps && right > eps) return -1;
      if (left > eps && right < -eps) return 1;
      return 0;
    }

    function turningPointAgreement(a, b) {
      const n = Math.min(a.length, b.length);
      if (n < 3) return 0.5;
      let score = 0;
      let weight = 0;
      for (let i = 1; i < n - 1; i++) {
        const ta = classifyTurningPoint(a, i);
        const tb = classifyTurningPoint(b, i);
        if (ta !== 0 || tb !== 0) {
          weight += 1;
          score += ta === tb ? 1 : 0;
        } else {
          weight += 0.5;
          score += 0.25;
        }
      }
      return weight ? score / weight : 0.5;
    }

    function percentileRank(value, arr) {
      if (!arr.length) return 0.5;
      let below = 0;
      let equal = 0;
      for (const v of arr) {
        if (v < value) below++;
        else if (v === value) equal++;
      }
      return (below + equal * 0.5) / arr.length;
    }

    function weightedQuantile(samples, q) {
      if (!samples.length) return null;
      const sorted = [...samples].sort((a, b) => a.value - b.value);
      let totalWeight = 0;
      for (const sample of sorted) totalWeight += sample.weight;
      if (totalWeight <= 0) return sorted[Math.floor(sorted.length / 2)].value;
      const target = totalWeight * q;
      let running = 0;
      for (const sample of sorted) {
        running += sample.weight;
        if (running >= target) return sample.value;
      }
      return sorted[sorted.length - 1].value;
    }

    function weightedAverage(samples) {
      if (!samples.length) return 0;
      let num = 0;
      let den = 0;
      for (const sample of samples) {
        num += sample.value * sample.weight;
        den += sample.weight;
      }
      return den ? num / den : 0;
    }

    function parseDatasetFromCsvText(text, preferredName) {
      const lines = text.split(/\r?\n/).filter(line => line.trim().length > 0);
      if (lines.length < 2) throw new Error('CSV appears empty.');

      const headers = parseCsvLine(lines[0]);
      const dateIndex = headers.findIndex(h => h.toLowerCase() === 'date');
      const closeIndex = headers.findIndex(h => {
        const v = h.toLowerCase();
        return v === 'close/last' || v === 'close';
      });

      if (dateIndex === -1) throw new Error('Could not find a Date column.');
      if (closeIndex === -1) throw new Error('Could not find a Close/Last or Close column.');

      const rows = [];
      for (let i = 1; i < lines.length; i++) {
        const row = parseCsvLine(lines[i]);
        const isoDate = parseDateToIso(row[dateIndex]);
        const rawClose = (row[closeIndex] || '').replace(/[$,]/g, '').trim();
        const close = Number(rawClose);
        if (isoDate && Number.isFinite(close)) {
          rows.push({ date: isoDate, close });
        }
      }

      if (!rows.length) throw new Error('No usable Date + Close rows were found.');

      rows.sort((a, b) => a.date.localeCompare(b.date));
      const latestDate = rows[rows.length - 1].date;
      const baseName = (preferredName || 'DATASET').trim() || 'DATASET';
      const savedName = `${baseName.toUpperCase()} ${latestDate}`;

      return {
        id: `${savedName}__${Date.now()}`,
        baseName: baseName.toUpperCase(),
        savedName,
        latestDate,
        createdAt: new Date().toISOString(),
        rows,
      };
    }

    function getClosePrices(dataset) {
      return dataset.rows.map(r => r.close);
    }

    function getStoredDatasets() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        return raw ? JSON.parse(raw) : [];
      } catch {
        return [];
      }
    }

    function setStoredDatasets(datasets) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(datasets));
    }

    function saveDataset(dataset) {
      const datasets = getStoredDatasets();
      const filtered = datasets.filter(d => String(d.baseName || '').toUpperCase() !== String(dataset.baseName || '').toUpperCase());
      filtered.unshift(dataset);
      setStoredDatasets(filtered);
      renderLibrary();
    }

    function deleteDataset(id) {
      const datasets = getStoredDatasets().filter(d => d.id !== id);
      setStoredDatasets(datasets);
      if (activeDataset && activeDataset.id === id) activeDataset = null;
      renderLibrary();
    }

    function deleteAllDatasets() {
      localStorage.removeItem(STORAGE_KEY);
      activeDataset = null;
      renderLibrary();
      setMessage('Deleted all saved datasets.');
    }

    function resetAnalysisDisplay() {
      lastAnalysisResult = null;
      if (chartInstance) {
        chartInstance.destroy();
        chartInstance = null;
      }
      document.getElementById('statStartDate').textContent = '-';
      document.getElementById('statEndDate').textContent = '-';
      document.getElementById('statDayLast').textContent = '-';
      document.getElementById('statChange').textContent = '-';
      document.getElementById('statProfit').textContent = '-';
      document.getElementById('statProfit').classList.remove('profit-positive', 'profit-negative');
      document.getElementById('statTradeSummary').textContent = '-';
      const body = document.getElementById('resultsBody');
      if (body) body.innerHTML = '';
      const lowList = document.getElementById('lowAnchorList');
      const highList = document.getElementById('highAnchorList');
      if (lowList) lowList.innerHTML = '';
      if (highList) highList.innerHTML = '';
    }

    function loadCachedAnalysis(dataset) {
      const cache = dataset?.analysisCache;
      if (!cache || !cache.projection) return false;

      lastAnalysisResult = {
        dataset,
        latestPrice: cache.latestPrice,
        projection: cache.projection,
        candidatePoolCount: cache.candidatePoolCount || 0,
        configCount: cache.configCount || 0,
        optimized: cache.optimized || dataset.optimizerSettings || null,
      };

      applySavedOptimizerSettings(dataset);
      updateTradeVisualization();
      return true;
    }

    function loadDatasetById(id) {
      const datasets = getStoredDatasets();
      const found = datasets.find(d => d.id === id);
      if (!found) return;
      activeDataset = found;
      uploadedDataset = null;
      document.getElementById('datasetName').value = found.baseName;
      applySavedOptimizerSettings(found);
      const loadedFromCache = loadCachedAnalysis(found);
      if (!loadedFromCache) resetAnalysisDisplay();
      setMessage(loadedFromCache
        ? `Loaded saved dataset: ${found.savedName} (cached analysis restored)`
        : `Loaded saved dataset: ${found.savedName}. Click Run analysis to calculate.`);
    }

    function renderLibrary() {
      const list = document.getElementById('libraryList');
      const datasets = [...getStoredDatasets()].sort((a, b) => {
        const gainA = Number(a?.analysisSummary?.gain365);
        const gainB = Number(b?.analysisSummary?.gain365);
        const aFinite = Number.isFinite(gainA);
        const bFinite = Number.isFinite(gainB);
        if (aFinite && bFinite && gainB !== gainA) return gainB - gainA;
        if (aFinite !== bFinite) return aFinite ? -1 : 1;
        return String(a.baseName || a.savedName || '').localeCompare(String(b.baseName || b.savedName || ''));
      });
      list.innerHTML = '';

      if (!datasets.length) {
        list.innerHTML = '<div class="tiny-note">No saved datasets yet.</div>';
        return;
      }

      for (const dataset of datasets) {
        const gain365 = Number(dataset?.analysisSummary?.gain365);
        const item = document.createElement('div');
        item.className = 'library-item';
        item.setAttribute('data-open-id', dataset.id);
        item.innerHTML = `
          <div class="library-item-main">
            <div class="library-item-title">${dataset.baseName || dataset.savedName}</div>
          </div>
          <div class="library-actions">
            <span class="gain-chip ${getGainClass(gain365)}">${Number.isFinite(gain365) ? formatSignedPercent(gain365) : '—'}</span>
            <button class="small-btn danger-btn" data-delete-id="${dataset.id}">Delete</button>
          </div>
        `;
        list.appendChild(item);
      }

      list.querySelectorAll('[data-open-id]').forEach(card => {
        card.addEventListener('click', async (e) => {
          if (e.target.closest('[data-delete-id]')) return;
          await loadDatasetById(card.getAttribute('data-open-id'));
        });
      });

      list.querySelectorAll('[data-delete-id]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          deleteDataset(btn.getAttribute('data-delete-id'));
        });
      });
    }

    function buildPatternLengthGrid(maxLen) {
      const set = new Set();
      const capped = Math.min(maxLen, 140);
      for (let i = 5; i <= Math.min(15, capped); i++) set.add(i);
      for (let i = 18; i <= Math.min(40, capped); i += 2) set.add(i);
      for (let i = 45; i <= Math.min(80, capped); i += 5) set.add(i);
      for (let i = 90; i <= capped; i += 10) set.add(i);
      return [...set].sort((a, b) => a - b);
    }

    function getStartStride(historyLength, patternLength) {
      if (historyLength > 2000) return Math.max(4, Math.floor(patternLength / 5));
      if (historyLength > 1200) return Math.max(3, Math.floor(patternLength / 6));
      if (historyLength > 800) return Math.max(2, Math.floor(patternLength / 7));
      if (historyLength > 500) return Math.max(1, Math.floor(patternLength / 9));
      return 1;
    }

    function maybeInsertTop(bucket, candidate, limit) {
      bucket.push(candidate);
      bucket.sort((a, b) => b.score - a.score);
      if (bucket.length > limit) bucket.length = limit;
    }

    function scorePatternMatch(target, section) {
      const nt = normalizeToFirst(target);
      const ns = normalizeToFirst(section);
      const rt = logReturns(target);
      const rs = logReturns(section);
      const dt = firstDiff(nt);
      const ds = firstDiff(ns);
      const ct = secondDiff(nt);
      const cs = secondDiff(ns);

      const maeScore = clamp01(1 - meanAbsError(nt, ns) / 0.18);
      const diffScore = clamp01(1 - meanAbsError(zNormalize(dt), zNormalize(ds)) / 1.8);
      const returnCorrScore = clamp01((correlation(rt, rs) + 1) / 2);
      const slopeCorrScore = clamp01((correlation(dt, ds) + 1) / 2);
      const curveCorrScore = clamp01((correlation(ct, cs) + 1) / 2);
      const turnScore = turningPointAgreement(nt, ns);

      const rangeT = Math.max(...nt) - Math.min(...nt);
      const rangeS = Math.max(...ns) - Math.min(...ns);
      const rangeScore = clamp01(1 - Math.abs(Math.log((rangeT + 1e-9) / (rangeS + 1e-9))) / Math.log(2.5));

      const volT = std(rt);
      const volS = std(rs);
      const volScore = clamp01(1 - Math.abs(Math.log((volT + 1e-9) / (volS + 1e-9))) / Math.log(2.5));

      const endT = nt[nt.length - 1] - 1;
      const endS = ns[ns.length - 1] - 1;
      const endScore = clamp01(1 - Math.abs(endT - endS) / Math.max(0.05, Math.abs(endT) + Math.abs(endS) + 0.02));

      const score = 100 * (
        0.22 * maeScore +
        0.14 * diffScore +
        0.14 * returnCorrScore +
        0.12 * slopeCorrScore +
        0.10 * curveCorrScore +
        0.10 * turnScore +
        0.08 * volScore +
        0.05 * rangeScore +
        0.05 * endScore
      );

      return {
        score,
        components: {
          maeScore,
          diffScore,
          returnCorrScore,
          slopeCorrScore,
          curveCorrScore,
          turnScore,
          volScore,
          rangeScore,
          endScore,
        },
        volRatio: volS ? volT / volS : 1,
      };
    }

    function projectFuturePath(target, section, futureRaw) {
      const latestPrice = target[target.length - 1];
      const sectionEnd = section[section.length - 1];
      const targetVol = std(logReturns(target));
      const sectionVol = std(logReturns(section));
      const volScale = clamp(Math.pow((targetVol + 1e-9) / (sectionVol + 1e-9), 0.5), 0.75, 1.35);

      const projected = [];
      let prevHist = sectionEnd;
      let current = latestPrice;
      for (let i = 0; i < futureRaw.length; i++) {
        const rawRet = safeLogReturn(prevHist, futureRaw[i]);
        const scaledRet = rawRet * volScale;
        current = current * Math.exp(scaledRet);
        const ratioProjection = latestPrice * (futureRaw[i] / sectionEnd);
        const blended = current * 0.65 + ratioProjection * 0.35;
        projected.push(blended);
        prevHist = futureRaw[i];
      }
      return projected;
    }

    function rangesOverlap(start1, end1, start2, end2) {
      return !(end1 < start2 || end2 < start1);
    }

    function selectTopMatchesNoOverlap(candidates, topK, overlapThreshold) {
      const selected = [];
      const protectedRanges = [];
      for (const candidate of candidates) {
        const start = candidate.historicalStartIndex;
        const end = candidate.historicalEndIndex;
        const shouldProtect = candidate.score >= overlapThreshold;
        if (shouldProtect) {
          const blocked = protectedRanges.some(([s, e]) => rangesOverlap(start, end, s, e));
          if (blocked) continue;
        }
        selected.push(candidate);
        if (shouldProtect) protectedRanges.push([start, end]);
        if (selected.length >= topK) break;
      }
      return selected;
    }

    function buildCandidatePool(closePrices) {
      const pool = [];
      for (const latestWindow of AUTO_SWEEP.latestWindows) {
        if (closePrices.length < latestWindow + 80) continue;
        const history = closePrices.slice(0, -latestWindow);
        const targetContext = closePrices.slice(-latestWindow);
        const patternLengths = buildPatternLengthGrid(Math.min(latestWindow, 140));

        for (const patternLength of patternLengths) {
          if (history.length < patternLength + MIN_FUTURE_DAYS) continue;
          const target = targetContext.slice(-patternLength);
          const bucket = [];
          const maxStart = history.length - patternLength - MIN_FUTURE_DAYS;
          const stride = getStartStride(history.length, patternLength);
          for (let start = 0; start <= maxStart; start += stride) {
            const section = history.slice(start, start + patternLength);
            const futureRaw = history.slice(start + patternLength, start + patternLength + PROJECTED_DAYS);
            if (futureRaw.length < MIN_FUTURE_DAYS) continue;

            const scored = scorePatternMatch(target, section);
            const projectedPath = projectFuturePath(target, section, futureRaw);
            const candidate = {
              id: `${latestWindow}_${patternLength}_${start}`,
              latestWindow,
              patternLength,
              historicalStartIndex: start,
              historicalEndIndex: start + patternLength - 1,
              score: scored.score,
              components: scored.components,
              volRatio: scored.volRatio,
              projectedPath,
            };
            maybeInsertTop(bucket, candidate, MAX_CANDIDATES_PER_LENGTH);
          }
          pool.push(...bucket);
        }
      }
      pool.sort((a, b) => b.score - a.score);
      return pool;
    }

    function buildConfigSweep(candidatePool) {
      const byWindow = new Map();
      for (const candidate of candidatePool) {
        if (!byWindow.has(candidate.latestWindow)) byWindow.set(candidate.latestWindow, []);
        byWindow.get(candidate.latestWindow).push(candidate);
      }
      for (const list of byWindow.values()) list.sort((a, b) => b.score - a.score);

      const configs = [];
      for (const latestWindow of AUTO_SWEEP.latestWindows) {
        const windowPool = byWindow.get(latestWindow) || [];
        if (!windowPool.length) continue;

        for (const minPattern of AUTO_SWEEP.minPatternLengths) {
          for (const maxPattern of AUTO_SWEEP.maxPatternCaps) {
            if (maxPattern < minPattern || maxPattern > latestWindow) continue;
            const eligible = windowPool.filter(c => c.patternLength >= minPattern && c.patternLength <= maxPattern);
            if (eligible.length < 6) continue;

            for (const topK of AUTO_SWEEP.topKs) {
              for (const overlapThreshold of AUTO_SWEEP.overlapThresholds) {
                const selected = selectTopMatchesNoOverlap(eligible, topK, overlapThreshold);
                const minNeeded = Math.max(4, Math.floor(topK * 0.66));
                if (selected.length < minNeeded) continue;

                const scoreMean = mean(selected.map(c => c.score));
                const distinctLengths = new Set(selected.map(c => c.patternLength)).size;
                const diversityBonus = 1 + (distinctLengths / Math.max(1, selected.length)) * 0.25;
                const coverageBonus = selected.length / topK;
                const configScore = scoreMean * diversityBonus * coverageBonus;

                configs.push({
                  key: `${latestWindow}_${minPattern}_${maxPattern}_${topK}_${overlapThreshold}`,
                  latestWindow,
                  minPattern,
                  maxPattern,
                  topK,
                  overlapThreshold,
                  selected,
                  configScore,
                });
              }
            }
          }
        }
      }

      configs.sort((a, b) => b.configScore - a.configScore);
      return configs.slice(0, MAX_CONFIGS_TO_KEEP);
    }

    function aggregateSupportedCandidates(configs) {
      const supportMap = new Map();
      const bestConfigScore = configs.length ? configs[0].configScore : 1;

      configs.forEach((config, configIndex) => {
        const configWeight = Math.pow(config.configScore / bestConfigScore, 2) * (1 - (configIndex / Math.max(1, configs.length)) * 0.15);
        config.selected.forEach((candidate, position) => {
          const positionWeight = 1 - (position / Math.max(1, config.selected.length)) * 0.25;
          const existing = supportMap.get(candidate.id) || {
            ...candidate,
            configSupport: 0,
            selectionCount: 0,
            bestConfigScore: 0,
          };
          existing.configSupport += configWeight * positionWeight;
          existing.selectionCount += 1;
          existing.bestConfigScore = Math.max(existing.bestConfigScore, config.configScore);
          supportMap.set(candidate.id, existing);
        });
      });

      const candidates = Array.from(supportMap.values());
      const maxSupport = Math.max(1, ...candidates.map(c => c.configSupport));
      candidates.forEach(candidate => {
        const supportBoost = candidate.configSupport / maxSupport;
        candidate.finalWeight = Math.pow(candidate.score / 100, 2.2) * (1 + supportBoost * 2.2) * (1 + Math.log1p(candidate.selectionCount) * 0.35);
      });
      candidates.sort((a, b) => b.finalWeight - a.finalWeight);
      return candidates;
    }

    function computeAnchors(paths, consensus, lowerBand, upperBand, latestPrice) {
      const anchors = [];
      for (let day = 0; day < PROJECTED_DAYS; day++) {
        const localStats = [];
        for (const path of paths) {
          if (day >= path.projectedPath.length) continue;
          const prev = day === 0 ? latestPrice : path.projectedPath[Math.max(0, day - 1)];
          const current = path.projectedPath[day];
          const next = day < path.projectedPath.length - 1 ? path.projectedPath[day + 1] : current;
          const windowStart = Math.max(0, day - 10);
          const windowEnd = Math.min(path.projectedPath.length - 1, day + 10);
          const localWindow = path.projectedPath.slice(windowStart, windowEnd + 1);
          const globalWindow = path.projectedPath;
          localStats.push({
            weight: path.finalWeight,
            isMin: current <= prev && current <= next ? 1 : 0,
            isMax: current >= prev && current >= next ? 1 : 0,
            localRank: percentileRank(current, localWindow),
            globalRank: percentileRank(current, globalWindow),
          });
        }

        if (!localStats.length) continue;
        const totalWeight = localStats.reduce((sum, x) => sum + x.weight, 0) || 1;
        const minConsistency = localStats.reduce((sum, x) => sum + x.weight * x.isMin, 0) / totalWeight;
        const maxConsistency = localStats.reduce((sum, x) => sum + x.weight * x.isMax, 0) / totalWeight;
        const avgLocalRank = localStats.reduce((sum, x) => sum + x.weight * x.localRank, 0) / totalWeight;
        const avgGlobalRank = localStats.reduce((sum, x) => sum + x.weight * x.globalRank, 0) / totalWeight;

        const lowStrength = clamp01((minConsistency - 0.45) / 0.35) * clamp01((0.35 - avgLocalRank) / 0.25) * (0.55 + 0.45 * (1 - avgGlobalRank));
        const highStrength = clamp01((maxConsistency - 0.45) / 0.35) * clamp01((avgLocalRank - 0.65) / 0.25) * (0.55 + 0.45 * avgGlobalRank);

        if (lowStrength > 0.18) {
          anchors.push({
            type: 'low',
            day,
            strength: lowStrength,
            magnitude: (consensus[day] - lowerBand[day]) * lowStrength,
          });
        }
        if (highStrength > 0.18) {
          anchors.push({
            type: 'high',
            day,
            strength: highStrength,
            magnitude: (upperBand[day] - consensus[day]) * highStrength,
          });
        }
      }
      return anchors.sort((a, b) => b.strength - a.strength);
    }

    function applyAnchors(consensus, lowerBand, upperBand, anchors) {
      const out = [...consensus];
      const strongestByDay = new Map();
      anchors.forEach(anchor => {
        const existing = strongestByDay.get(anchor.day);
        if (!existing || anchor.strength > existing.strength) strongestByDay.set(anchor.day, anchor);
      });

      for (const anchor of strongestByDay.values()) {
        const i = anchor.day;
        const sign = anchor.type === 'low' ? -1 : 1;
        const bump = sign * anchor.magnitude * 1.15;
        out[i] += bump;

        const neighborLift1 = bump * -0.18;
        const neighborLift2 = bump * -0.08;
        if (i - 1 >= 0) out[i - 1] += neighborLift1;
        if (i + 1 < out.length) out[i + 1] += neighborLift1;
        if (i - 2 >= 0) out[i - 2] += neighborLift2;
        if (i + 2 < out.length) out[i + 2] += neighborLift2;

        if (anchor.type === 'low') {
          const room = consensus[i] - lowerBand[i];
          out[i] = Math.max(lowerBand[i] - room * 0.3, out[i]);
        } else {
          const room = upperBand[i] - consensus[i];
          out[i] = Math.min(upperBand[i] + room * 0.3, out[i]);
        }
      }

      return out;
    }

    function smoothPath(values, anchors) {
      const anchorDays = new Set(
        anchors
          .filter(anchor => anchor.strength >= 0.24)
          .map(anchor => anchor.day)
      );

      let out = [...values];
      for (let pass = 0; pass < 2; pass++) {
        const next = [...out];
        for (let i = 1; i < out.length - 1; i++) {
          if (anchorDays.has(i)) continue;
          next[i] = out[i] * 0.68 + out[i - 1] * 0.16 + out[i + 1] * 0.16;
        }
        out = next;
      }
      return out;
    }

    function buildConsensusProjection(candidates, latestPrice) {
      const kept = candidates.slice(0, 90);
      const totalWeight = kept.reduce((sum, c) => sum + c.finalWeight, 0) || 1;
      const lowerBand = [];
      const medianBand = [];
      const upperBand = [];
      const supportCurve = [];

      for (let day = 0; day < PROJECTED_DAYS; day++) {
        const samples = [];
        let dayWeight = 0;
        for (const candidate of kept) {
          if (day < candidate.projectedPath.length) {
            samples.push({ value: candidate.projectedPath[day], weight: candidate.finalWeight });
            dayWeight += candidate.finalWeight;
          }
        }

        if (!samples.length) {
          const fallback = day > 0 ? medianBand[day - 1] : latestPrice;
          lowerBand.push(fallback);
          medianBand.push(fallback);
          upperBand.push(fallback);
          supportCurve.push(0);
          continue;
        }

        lowerBand.push(weightedQuantile(samples, 0.18));
        medianBand.push(weightedQuantile(samples, 0.50));
        upperBand.push(weightedQuantile(samples, 0.82));
        supportCurve.push(dayWeight / totalWeight);
      }

      const anchors = computeAnchors(kept, medianBand, lowerBand, upperBand, latestPrice);
      const anchored = applyAnchors(medianBand, lowerBand, upperBand, anchors);
      const smoothed = smoothPath(anchored, anchors);

      return {
        members: kept,
        lowerBand,
        medianBand: smoothed,
        upperBand,
        supportCurve,
        anchors,
      };
    }

    function buildProjectedDateLabels(latestCsvDate, count) {
      const labels = [];
      for (let i = 1; i <= count; i++) {
        labels.push(formatIsoDate(addDaysIso(latestCsvDate, i)));
      }
      return labels;
    }

    function getSelectedViewDays() {
      return Math.min(selectedViewDays, PROJECTED_DAYS);
    }

    function getHorizonLabel(days) {
      if (days === 365) return '1Y';
      return `${days}D`;
    }

    function formatSignedPercent(value) {
      if (!Number.isFinite(value)) return '—';
      return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`;
    }

    function getGainClass(value) {
      if (!Number.isFinite(value)) return '';
      return value >= 0 ? 'gain-positive' : 'gain-negative';
    }

    function computeProjectionSummary(latestPrice, projection) {
      function gainAt(dayCount) {
        const idx = Math.min(dayCount, projection.medianBand.length) - 1;
        if (idx < 0) return null;
        const price = projection.medianBand[idx];
        return latestPrice ? ((price - latestPrice) / latestPrice) * 100 : null;
      }
      return {
        gain30: gainAt(30),
        gain90: gainAt(90),
        gain365: gainAt(365),
        computedAt: new Date().toISOString(),
      };
    }

    function updateStoredDatasetState(id, updates) {
      if (!id || !updates || typeof updates !== 'object') return;
      const datasets = getStoredDatasets();
      const idx = datasets.findIndex(d => d.id === id);
      if (idx === -1) return;
      datasets[idx] = { ...datasets[idx], ...updates };
      setStoredDatasets(datasets);
    }

    function compactProjectionForStorage(projection) {
      if (!projection) return null;
      return {
        lowerBand: projection.lowerBand,
        medianBand: projection.medianBand,
        upperBand: projection.upperBand,
        supportCurve: projection.supportCurve,
        anchors: projection.anchors,
        memberCount: projection.memberCount ?? projection.members?.length ?? 0,
      };
    }

    function getMonthKeyForProjectedDay(latestDate, day) {
      return addDaysIso(latestDate, day + 1).slice(0, 7);
    }

    function limitSignalsToMonthlyMax(signals, latestDate) {
      function pickStrongestPerMonth(list) {
        const byMonth = new Map();
        for (const signal of list) {
          const monthKey = getMonthKeyForProjectedDay(latestDate, signal.day);
          const existing = byMonth.get(monthKey);
          if (!existing || signal.score > existing.score) byMonth.set(monthKey, signal);
        }
        return Array.from(byMonth.values()).sort((a, b) => a.day - b.day);
      }

      return {
        buySignals: pickStrongestPerMonth(signals.buySignals),
        sellSignals: pickStrongestPerMonth(signals.sellSignals),
      };
    }

    function applySavedOptimizerSettings(dataset) {
      if (!dataset || !dataset.optimizerSettings) return;
      const settings = dataset.optimizerSettings;
      if (Number.isFinite(settings.intensity)) {
        document.getElementById('signalIntensity').value = String(settings.intensity);
      }
      if (Number.isFinite(settings.sharesPerTrade)) {
        document.getElementById('sharesPerTrade').value = String(settings.sharesPerTrade);
      }
      if (Number.isFinite(settings.horizonDays)) {
        selectedViewDays = Math.max(30, Math.min(PROJECTED_DAYS, Number(settings.horizonDays)));
      }
      updateSignalSliderReadouts();
      document.querySelectorAll('[data-view-days]').forEach(btn => {
        btn.classList.toggle('is-active', Number(btn.getAttribute('data-view-days')) === selectedViewDays);
      });
    }

    function filterSignalsForHorizon(signals, days) {
      return {
        buySignals: signals.buySignals.filter(signal => signal.day < days),
        sellSignals: signals.sellSignals.filter(signal => signal.day < days),
      };
    }

    function setViewDays(days) {
      selectedViewDays = days;
      document.querySelectorAll('[data-view-days]').forEach(btn => {
        btn.classList.toggle('is-active', Number(btn.getAttribute('data-view-days')) === days);
      });
      if (lastAnalysisResult) updateTradeVisualization();
    }

    function getSignalSettings() {
      return {
        intensity: Number(document.getElementById('signalIntensity').value),
        sharesPerTrade: Number(document.getElementById('sharesPerTrade').value),
      };
    }

    function updateSignalSliderReadouts() {
      document.getElementById('signalIntensityValue').textContent = document.getElementById('signalIntensity').value;
      document.getElementById('sharesPerTradeValue').textContent = document.getElementById('sharesPerTrade').value;
    }

    function buildProjectionFromConfig(config, latestPrice) {
      const maxScore = Math.max(1, ...config.selected.map(candidate => candidate.score));
      const weightedCandidates = config.selected.map((candidate, idx) => ({
        ...candidate,
        selectionCount: 1,
        finalWeight: Math.pow(candidate.score / maxScore, 2.2) * (1 + ((config.selected.length - idx) / Math.max(1, config.selected.length)) * 0.18),
      }));
      return buildConsensusProjection(weightedCandidates, latestPrice);
    }

    function simulateProjectionProfit(projection, latestPrice, latestDate, intensity, horizonDays) {
      const rawSignals = buildTradeSignals(
        projection.medianBand,
        projection.lowerBand,
        projection.upperBand,
        projection.supportCurve,
        projection.anchors,
        intensity,
      );
      const monthlySignals = limitSignalsToMonthlyMax(rawSignals, latestDate);
      const visibleSignals = filterSignalsForHorizon(monthlySignals, horizonDays);
      const visibleConsensus = projection.medianBand.slice(0, horizonDays);
      return simulateTradePlan(visibleConsensus, latestPrice, latestDate, visibleSignals, 1);
    }

    function optimizeForProfit(latestPrice, latestDate, aggregateProjection, configs) {
      const projectionOptions = [
        {
          sourceType: 'aggregate',
          sourceKey: 'aggregate',
          sourceLabel: 'Aggregate consensus',
          projection: aggregateProjection,
          configScore: configs[0]?.configScore || 0,
        },
        ...configs.map((config, index) => ({
          sourceType: 'config',
          sourceKey: config.key,
          sourceLabel: `Config ${index + 1}`,
          projection: buildProjectionFromConfig(config, latestPrice),
          configScore: config.configScore,
        })),
      ];

      let best = null;
      for (const option of projectionOptions) {
        for (const intensity of SIGNAL_INTENSITY_GRID) {
          const tradePlan = simulateProjectionProfit(option.projection, latestPrice, latestDate, intensity, ANALYSIS_HORIZON_DAYS);
          const tieBreaker = (option.sourceType === 'aggregate' ? 0.000001 : 0) + ((option.configScore || 0) / 1e9);
          const objective = tradePlan.totalProfit + tieBreaker;
          if (!best || objective > best.objective) {
            best = {
              ...option,
              horizonDays: ANALYSIS_HORIZON_DAYS,
              intensity,
              tradePlan,
              objective,
              profitPerShare: tradePlan.totalProfit,
            };
          }
        }
      }

      return best || {
        sourceType: 'aggregate',
        sourceKey: 'aggregate',
        sourceLabel: 'Aggregate consensus',
        projection: aggregateProjection,
        horizonDays: ANALYSIS_HORIZON_DAYS,
        intensity: Number(document.getElementById('signalIntensity').value),
        tradePlan: simulateProjectionProfit(aggregateProjection, latestPrice, latestDate, Number(document.getElementById('signalIntensity').value), ANALYSIS_HORIZON_DAYS),
        objective: 0,
        profitPerShare: 0,
      };
    }

    function buildTradeSignals(consensus, lowerBand, upperBand, supportCurve, anchors, intensity) {
      const anchorMap = new Map();
      for (const anchor of anchors) {
        const existing = anchorMap.get(anchor.day);
        if (!existing || anchor.strength > existing.strength) anchorMap.set(anchor.day, anchor);
      }

      const normalizedIntensity = clamp01(intensity / 100);
      const minGap = Math.round(4 + normalizedIntensity * 10);
      const threshold = 0.20 + normalizedIntensity * 0.38;
      const maxSignalsPerSide = Math.max(4, Math.round(16 - normalizedIntensity * 8));

      const buys = [];
      const sells = [];
      const buyTaken = [];
      const sellTaken = [];

      for (let i = 2; i < consensus.length - 2; i++) {
        const prev2 = consensus[i - 2];
        const prev1 = consensus[i - 1];
        const curr = consensus[i];
        const next1 = consensus[i + 1];
        const next2 = consensus[i + 2];
        const bandWidth = Math.max(upperBand[i] - lowerBand[i], Math.abs(curr) * 0.02, 1e-9);
        const bandPos = clamp01((curr - lowerBand[i]) / bandWidth);
        const leftAvg = (prev2 + prev1) / 2;
        const rightAvg = (next1 + next2) / 2;
        const localMean = (leftAvg + rightAvg) / 2;
        const localProminence = Math.abs(localMean - curr) / bandWidth;
        const windowStart = Math.max(0, i - 10);
        const windowEnd = Math.min(consensus.length, i + 11);
        const localWindow = consensus.slice(windowStart, windowEnd);
        const localRank = percentileRank(curr, localWindow);
        const support = supportCurve[i] || 0;
        const anchor = anchorMap.get(i);
        const anchorStrength = anchor ? anchor.strength : 0;

        const isLow = curr <= prev1 && curr <= next1 && curr <= prev2 && curr <= next2;
        const isHigh = curr >= prev1 && curr >= next1 && curr >= prev2 && curr >= next2;

        if (isLow) {
          const score = clamp01(
            0.36 * clamp01((0.42 - bandPos) / 0.42) +
            0.22 * clamp01((0.34 - localRank) / 0.34) +
            0.22 * clamp01(localProminence / 0.75) +
            0.10 * clamp01(support / 0.9) +
            0.10 * clamp01(anchorStrength / 0.75)
          );
          if (score >= threshold) buys.push({ day: i, price: curr, score, type: 'buy' });
        }

        if (isHigh) {
          const score = clamp01(
            0.36 * clamp01((bandPos - 0.58) / 0.42) +
            0.22 * clamp01((localRank - 0.66) / 0.34) +
            0.22 * clamp01(localProminence / 0.75) +
            0.10 * clamp01(support / 0.9) +
            0.10 * clamp01(anchorStrength / 0.75)
          );
          if (score >= threshold) sells.push({ day: i, price: curr, score, type: 'sell' });
        }
      }

      function spacedSelect(candidates, selected, limit) {
        candidates.sort((a, b) => b.score - a.score);
        const chosen = [];
        for (const candidate of candidates) {
          const tooClose = selected.some(day => Math.abs(day - candidate.day) < minGap) || chosen.some(item => Math.abs(item.day - candidate.day) < minGap);
          if (tooClose) continue;
          chosen.push(candidate);
          if (chosen.length >= limit) break;
        }
        chosen.sort((a, b) => a.day - b.day);
        return chosen;
      }

      const buySignals = spacedSelect(buys, buyTaken, maxSignalsPerSide);
      buySignals.forEach(signal => buyTaken.push(signal.day));
      const sellSignals = spacedSelect(sells, sellTaken, maxSignalsPerSide);
      sellSignals.forEach(signal => sellTaken.push(signal.day));

      return { buySignals, sellSignals };
    }

    function simulateTradePlan(consensus, latestPrice, latestDate, signals, sharesPerTrade) {
      const events = [
        ...signals.buySignals.map(signal => ({ ...signal, shares: sharesPerTrade })),
        ...signals.sellSignals.map(signal => ({ ...signal, shares: sharesPerTrade })),
      ].sort((a, b) => a.day - b.day || (a.type === 'buy' ? -1 : 1));

      const lots = [];
      let realizedProfit = 0;
      let sharesHeld = 0;
      let buyCount = 0;
      let sellCount = 0;

      for (const event of events) {
        if (event.type === 'buy') {
          lots.push({ shares: event.shares, price: event.price });
          sharesHeld += event.shares;
          buyCount += 1;
          continue;
        }

        let remainingToSell = Math.min(event.shares, sharesHeld);
        if (remainingToSell <= 0) continue;
        sellCount += 1;
        sharesHeld -= remainingToSell;
        while (remainingToSell > 0 && lots.length) {
          const lot = lots[0];
          const qty = Math.min(lot.shares, remainingToSell);
          realizedProfit += (event.price - lot.price) * qty;
          lot.shares -= qty;
          remainingToSell -= qty;
          if (lot.shares <= 0) lots.shift();
        }
      }

      const finalPrice = consensus[consensus.length - 1] ?? latestPrice;
      let unrealizedProfit = 0;
      for (const lot of lots) unrealizedProfit += (finalPrice - lot.price) * lot.shares;
      const totalProfit = realizedProfit + unrealizedProfit;

      return {
        buySignals: signals.buySignals,
        sellSignals: signals.sellSignals,
        buyCount,
        sellCount,
        sharesHeld,
        sharesPerTrade,
        realizedProfit,
        unrealizedProfit,
        totalProfit,
        finalPrice,
        firstSignalDate: events.length ? addDaysIso(latestDate, events[0].day + 1) : null,
        lastSignalDate: events.length ? addDaysIso(latestDate, events[events.length - 1].day + 1) : null,
      };
    }

    function updateTradeVisualization() {
      updateSignalSliderReadouts();
      if (!lastAnalysisResult) return;

      const { dataset, latestPrice, projection } = lastAnalysisResult;
      const candidatePoolCount = lastAnalysisResult.candidatePoolCount ?? lastAnalysisResult.candidatePool?.length ?? 0;
      const configCount = lastAnalysisResult.configCount ?? lastAnalysisResult.configs?.length ?? 0;
      const memberCount = projection.memberCount ?? projection.members?.length ?? 0;
      const settings = getSignalSettings();
      const viewDays = getSelectedViewDays();
      const rawSignals = buildTradeSignals(
        projection.medianBand,
        projection.lowerBand,
        projection.upperBand,
        projection.supportCurve,
        projection.anchors,
        settings.intensity,
      );
      const monthlySignals = limitSignalsToMonthlyMax(rawSignals, dataset.latestDate);
      const visibleSignals = filterSignalsForHorizon(monthlySignals, viewDays);
      const visibleConsensus = projection.medianBand.slice(0, viewDays);
      const visibleLowerBand = projection.lowerBand.slice(0, viewDays);
      const visibleUpperBand = projection.upperBand.slice(0, viewDays);
      const tradePlan = simulateTradePlan(
        visibleConsensus,
        latestPrice,
        dataset.latestDate,
        visibleSignals,
        settings.sharesPerTrade,
      );

      renderChart(
        latestPrice,
        visibleConsensus,
        visibleLowerBand,
        visibleUpperBand,
        dataset.latestDate,
        tradePlan,
      );
      loadStats({
        rowCount: dataset.rows.length,
        latestPrice,
        memberCount,
        configCount,
        consensus: visibleConsensus,
        latestDate: dataset.latestDate,
        tradePlan,
        horizonDays: viewDays,
      });

      setMessage(
        `Analysis complete.
` +
        `Dataset: ${dataset.savedName || dataset.baseName || 'Unsaved dataset'}
` +
        `Visible window: ${viewDays} days
` +
        `Candidate pool: ${candidatePoolCount}
` +
        `Stable configs kept: ${configCount}
` +
        `Consensus members kept: ${memberCount}
` +
        `Buy signals: ${tradePlan.buyCount}
` +
        `Sell signals: ${tradePlan.sellCount}
` +
        `Projected strategy P/L: ${formatMoney(tradePlan.totalProfit)}
` +
        `Open shares at projection end: ${tradePlan.sharesHeld}`
      );
    }

    function formatMoney(value) {
      const safe = Number.isFinite(value) ? value : 0;
      return `${safe >= 0 ? '+' : '-'}$${Math.abs(safe).toFixed(2)}`;
    }

    function renderChart(latestPrice, consensus, lowerBand, upperBand, latestCsvDate, tradePlan = null) {
      const ctx = document.getElementById('chart');
      if (chartInstance) chartInstance.destroy();

      const labels = buildProjectedDateLabels(latestCsvDate, consensus.length);
      const buyMarkers = Array(consensus.length).fill(null);
      const sellMarkers = Array(consensus.length).fill(null);
      if (tradePlan) {
        tradePlan.buySignals.forEach(signal => {
          if (signal.day >= 0 && signal.day < buyMarkers.length) buyMarkers[signal.day] = signal.price;
        });
        tradePlan.sellSignals.forEach(signal => {
          if (signal.day >= 0 && signal.day < sellMarkers.length) sellMarkers[signal.day] = signal.price;
        });
      }

      chartInstance = new Chart(ctx, {
        type: 'line',
        data: {
          labels,
          datasets: [
            {
              label: 'Lower band',
              data: lowerBand,
              borderColor: 'rgba(122, 162, 255, 0)',
              pointRadius: 0,
              tension: 0.2,
            },
            {
              label: 'Consensus band',
              data: upperBand,
              borderColor: 'rgba(122, 162, 255, 0)',
              backgroundColor: 'rgba(122, 162, 255, 0.16)',
              fill: '-1',
              pointRadius: 0,
              tension: 0.2,
            },
            {
              label: 'Structural consensus',
              data: consensus,
              borderColor: '#7aa2ff',
              backgroundColor: 'rgba(122, 162, 255, 0.15)',
              borderWidth: 3,
              pointRadius: 0,
              tension: 0.22,
            },
            {
              label: 'Buy points',
              data: buyMarkers,
              borderColor: '#7ee787',
              backgroundColor: '#7ee787',
              pointBackgroundColor: '#7ee787',
              pointBorderColor: '#7ee787',
              pointRadius: 5,
              pointHoverRadius: 6,
              showLine: false,
              tension: 0,
            },
            {
              label: 'Sell points',
              data: sellMarkers,
              borderColor: '#ff7b72',
              backgroundColor: '#ff7b72',
              pointBackgroundColor: '#ff7b72',
              pointBorderColor: '#ff7b72',
              pointRadius: 5,
              pointHoverRadius: 6,
              showLine: false,
              tension: 0,
            },
            {
              label: 'Current latest price',
              data: Array(consensus.length).fill(latestPrice),
              borderColor: '#7ee787',
              borderDash: [6, 6],
              borderWidth: 1.5,
              pointRadius: 0,
              tension: 0,
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { labels: { color: '#e8eefc' } },
            tooltip: {
              callbacks: {
                title: (items) => items.length ? items[0].label : '',
                label: (ctx) => {
                  const value = Number(ctx.parsed.y);
                  if (ctx.dataset.label === 'Buy points' && value) {
                    return `Buy: ${value.toFixed(4)}`;
                  }
                  if (ctx.dataset.label === 'Sell points' && value) {
                    return `Sell: ${value.toFixed(4)}`;
                  }
                  return `${ctx.dataset.label}: ${value.toFixed(4)}`;
                }
              }
            }
          },
          scales: {
            x: {
              ticks: {
                color: '#9db0dd',
                maxRotation: 45,
                minRotation: 45,
                autoSkip: true,
                maxTicksLimit: 12,
              },
              grid: { color: 'rgba(157, 176, 221, 0.12)' },
              title: { display: true, text: 'Projected date', color: '#9db0dd' }
            },
            y: {
              ticks: { color: '#9db0dd' },
              grid: { color: 'rgba(157, 176, 221, 0.12)' },
              title: { display: true, text: 'Projected close price', color: '#9db0dd' }
            }
          }
        }
      });
    }

    function renderMatchesTable(matches, dataset) {
      const body = document.getElementById('resultsBody');
      body.innerHTML = '';
      matches.slice(0, 18).forEach((m, idx) => {
        const tr = document.createElement('tr');
        const startDate = dataset.rows[m.historicalStartIndex]?.date || '-';
        const endDate = dataset.rows[m.historicalEndIndex]?.date || '-';
        tr.innerHTML = `
          <td>${idx + 1}</td>
          <td>${m.latestWindow}</td>
          <td>${m.patternLength}</td>
          <td>${m.score.toFixed(2)}</td>
          <td>${m.selectionCount}×</td>
          <td>${formatIsoDate(startDate)} → ${formatIsoDate(endDate)}</td>
        `;
        body.appendChild(tr);
      });
    }

    function renderAnchors(anchors, latestDate) {
      const lowList = document.getElementById('lowAnchorList');
      const highList = document.getElementById('highAnchorList');
      lowList.innerHTML = '';
      highList.innerHTML = '';

      const lows = anchors.filter(a => a.type === 'low').slice(0, 6);
      const highs = anchors.filter(a => a.type === 'high').slice(0, 6);

      function appendItems(target, items) {
        if (!items.length) {
          target.innerHTML = '<div class="tiny-note">No strong anchors found.</div>';
          return;
        }
        items.forEach(anchor => {
          const el = document.createElement('div');
          el.className = 'anchor-item';
          el.innerHTML = `
            <span>${formatIsoDate(addDaysIso(latestDate, anchor.day + 1))}</span>
            <span>${(anchor.strength * 100).toFixed(1)}%</span>
          `;
          target.appendChild(el);
        });
      }

      appendItems(lowList, lows);
      appendItems(highList, highs);
    }

    function setMessage(text) {
      document.getElementById('message').textContent = text;
    }

    function loadStats({ rowCount, latestPrice, memberCount, configCount, consensus, latestDate, tradePlan, horizonDays }) {
      document.getElementById('pillPrices').textContent = `Rows: ${rowCount}`;
      document.getElementById('pillLatest').textContent = `Latest: ${latestPrice.toFixed(4)} on ${formatIsoDate(latestDate)}`;
      document.getElementById('pillMembers').textContent = `Ensemble members: ${memberCount}`;
      document.getElementById('pillConfigs').textContent = `Configs kept: ${configCount}`;
      document.getElementById('pillProjection').textContent = `Projected days: ${horizonDays}`;

      const startDate = addDaysIso(latestDate, 1);
      const endDate = addDaysIso(latestDate, horizonDays);
      document.getElementById('statStartDate').textContent = formatIsoDate(startDate);
      document.getElementById('statEndDate').textContent = formatIsoDate(endDate);
      const endPrice = consensus[consensus.length - 1];
      const pct = consensus.length ? ((endPrice - latestPrice) / latestPrice) * 100 : 0;
      const absMove = consensus.length ? (endPrice - latestPrice) : 0;
      const horizonLabel = getHorizonLabel(horizonDays);
      document.getElementById('statDayLast').innerHTML = Number.isFinite(endPrice)
        ? `${endPrice.toFixed(4)}<span class="sub-v">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% over ${horizonLabel}</span>`
        : '-';
      document.getElementById('statChange').innerHTML = Number.isFinite(endPrice)
        ? `${absMove >= 0 ? '+' : ''}${absMove.toFixed(4)}<span class="sub-v">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% start → end</span>`
        : '-';

      const profitEl = document.getElementById('statProfit');
      const summaryEl = document.getElementById('statTradeSummary');
      if (!tradePlan) {
        profitEl.textContent = '-';
        profitEl.classList.remove('profit-positive', 'profit-negative');
        summaryEl.textContent = '-';
        return;
      }

      profitEl.innerHTML = `${formatMoney(tradePlan.totalProfit)} (${tradePlan.sharesPerTrade} sh/trade)<span class="sub-v">${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% over ${horizonLabel}</span>`;
      profitEl.classList.remove('profit-positive', 'profit-negative');
      profitEl.classList.add(tradePlan.totalProfit >= 0 ? 'profit-positive' : 'profit-negative');
      summaryEl.textContent = `${tradePlan.buyCount} buys · ${tradePlan.sellCount} sells · ${tradePlan.sharesHeld} open`;
    }

    function getWorkingDataset() {
      return activeDataset || uploadedDataset;
    }

    async function runAnalysis() {
      try {
        const dataset = getWorkingDataset();
        if (!dataset) throw new Error('Please upload a CSV, load data, or load a saved dataset first.');

        const closePrices = getClosePrices(dataset);
        if (closePrices.length < 260) {
          throw new Error('This automatic version needs more history. Try at least 260 usable price rows.');
        }

        setMessage('Running automatic ensemble sweep...');
        await new Promise(resolve => setTimeout(resolve, 0));

        const candidatePool = buildCandidatePool(closePrices);
        if (!candidatePool.length) throw new Error('No candidate pool could be built from this dataset.');

        setMessage('Scoring and filtering repeating regimes...');
        await new Promise(resolve => setTimeout(resolve, 0));

        const configs = buildConfigSweep(candidatePool);
        if (!configs.length) throw new Error('No stable configurations survived the sweep.');

        const supportedCandidates = aggregateSupportedCandidates(configs);
        if (!supportedCandidates.length) throw new Error('No supported candidates remained after consensus filtering.');

        setMessage('Building 365-day structural consensus...');
        await new Promise(resolve => setTimeout(resolve, 0));

        const latestPrice = closePrices[closePrices.length - 1];
        const aggregateProjection = buildConsensusProjection(supportedCandidates, latestPrice);
        const optimized = optimizeForProfit(latestPrice, dataset.latestDate, aggregateProjection, configs);
        const projection = compactProjectionForStorage(optimized.projection);

        document.getElementById('signalIntensity').value = String(optimized.intensity);
        updateSignalSliderReadouts();
        setViewDays(ANALYSIS_HORIZON_DAYS);

        renderMatchesTable(supportedCandidates, dataset);
        renderAnchors(projection.anchors, dataset.latestDate);

        const summary = computeProjectionSummary(latestPrice, projection);
        const optimizerSettings = {
          sourceType: optimized.sourceType,
          sourceKey: optimized.sourceKey,
          sourceLabel: optimized.sourceLabel,
          horizonDays: ANALYSIS_HORIZON_DAYS,
          intensity: optimized.intensity,
          sharesPerTrade: Number(document.getElementById('sharesPerTrade').value),
          profitPerShare: optimized.profitPerShare,
          savedAt: new Date().toISOString(),
        };
        const analysisCache = {
          latestPrice,
          candidatePoolCount: candidatePool.length,
          configCount: configs.length,
          projection,
          optimized: optimizerSettings,
          savedAt: new Date().toISOString(),
        };

        dataset.analysisSummary = summary;
        dataset.optimizerSettings = optimizerSettings;
        dataset.analysisCache = analysisCache;
        if (uploadedDataset && uploadedDataset.savedName === dataset.savedName) {
          uploadedDataset.analysisSummary = summary;
          uploadedDataset.optimizerSettings = optimizerSettings;
          uploadedDataset.analysisCache = analysisCache;
        }
        if (activeDataset && activeDataset.id === dataset.id) {
          activeDataset.analysisSummary = summary;
          activeDataset.optimizerSettings = optimizerSettings;
          activeDataset.analysisCache = analysisCache;
        }
        updateStoredDatasetState(dataset.id, { analysisSummary: summary, optimizerSettings, analysisCache });
        renderLibrary();

        lastAnalysisResult = {
          dataset,
          latestPrice,
          candidatePoolCount: candidatePool.length,
          configCount: configs.length,
          projection,
          optimized,
        };

        updateTradeVisualization();
      } catch (err) {
        setMessage(err.message || String(err));
      }
    }

    async function handleFileUpload(file) {
      const text = await file.text();
      const preferredName = document.getElementById('datasetName').value;
      uploadedDataset = parseDatasetFromCsvText(text, preferredName);
      activeDataset = uploadedDataset;
      resetAnalysisDisplay();
      setMessage(`Loaded uploaded dataset: ${uploadedDataset.savedName}. Click Run analysis to calculate.`);
    }

    function saveUploadedDataset() {
      try {
        if (!uploadedDataset) throw new Error('Upload a CSV first before saving.');
        const preferredName = document.getElementById('datasetName').value;
        const normalizedBaseName = (preferredName || uploadedDataset.baseName || 'DATASET').trim().toUpperCase();
        const existing = getStoredDatasets().find(d => String(d.baseName || '').toUpperCase() === normalizedBaseName);
        const renamed = {
          ...uploadedDataset,
          baseName: normalizedBaseName,
        };
        renamed.savedName = `${renamed.baseName} ${renamed.latestDate}`;
        renamed.id = existing ? existing.id : `${renamed.savedName}__${Date.now()}`;
        saveDataset(renamed);
        activeDataset = renamed;
        uploadedDataset = renamed;
        setMessage(`${existing ? 'Replaced' : 'Saved'} dataset as ${renamed.savedName}`);
      } catch (err) {
        setMessage(err.message || String(err));
      }
    }

    document.getElementById('csvFile').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        await handleFileUpload(file);
      } catch (err) {
        uploadedDataset = null;
        setMessage(err.message || String(err));
      }
    });

    document.getElementById('runBtn').addEventListener('click', runAnalysis);
    document.getElementById('saveBtn').addEventListener('click', saveUploadedDataset);
    document.getElementById('deleteAllBtn').addEventListener('click', deleteAllDatasets);
    document.getElementById('signalIntensity').addEventListener('input', updateTradeVisualization);
    document.getElementById('sharesPerTrade').addEventListener('input', updateTradeVisualization);
    document.querySelectorAll('[data-view-days]').forEach(btn => {
      btn.addEventListener('click', () => setViewDays(Number(btn.getAttribute('data-view-days'))));
    });

    document.getElementById('sampleBtn').addEventListener('click', () => {
      const rows = [];
      let v = 100;
      const latestDate = parseDateToIso(new Date().toISOString().slice(0, 10));
      const startDate = addDaysIso(latestDate, -999);
      for (let i = 0; i < 1000; i++) {
        const waveA = Math.sin(i / 11) * 1.3;
        const waveB = Math.cos(i / 37) * 2.1;
        const waveC = Math.sin(i / 97) * 4.5;
        const drift = i > 1100 ? 0.06 : 0.03;
        v += waveA + waveB + waveC + drift + (Math.random() - 0.5) * 1.25;
        rows.push({ date: addDaysIso(startDate, i), close: Number(v.toFixed(4)) });
      }
      const preferredName = document.getElementById('datasetName').value || 'SAMPLE';
      uploadedDataset = {
        id: `sample__${Date.now()}`,
        baseName: preferredName.toUpperCase(),
        savedName: `${preferredName.toUpperCase()} ${rows[rows.length - 1].date}`,
        latestDate: rows[rows.length - 1].date,
        createdAt: new Date().toISOString(),
        rows,
      };
      activeDataset = uploadedDataset;
      resetAnalysisDisplay();
      setMessage(`Loaded sample dataset: ${uploadedDataset.savedName}. Click Run analysis to calculate.`);
    });

    updateSignalSliderReadouts();
    setViewDays(ANALYSIS_HORIZON_DAYS);
    renderLibrary();
  