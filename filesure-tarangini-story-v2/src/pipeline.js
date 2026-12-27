// Pure data-normalization, anomaly-detection, and story-synthesis module
export function normalizeDate(raw) {
  if (!raw || typeof raw !== "string") return { iso: null, valid: false, nonStandard: true, reason: "Missing date" };
  const s = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { iso: s, valid: true, nonStandard: false, reason: null };
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmy) {
    const day = parseInt(dmy[1], 10);
    const month = parseInt(dmy[2], 10);
    const year = parseInt(dmy[3], 10);
    const valid = month >= 1 && month <= 12 && day >= 1 && day <= 31;
    const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return { iso, valid, nonStandard: true, reason: valid ? "DD/MM/YYYY normalized" : "Invalid calendar date" };
  }
  return { iso: null, valid: false, nonStandard: true, reason: `Unrecognized date "${s}"` };
}

export function toLakhs(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const u = String(unit || "lakhs").toLowerCase().trim();
  if (u === "rupees" || u === "inr" || u === "rs") return n / 100000;
  if (u === "crores" || u === "crore" || u === "cr") return n * 100;
  return n;
}

export function fyStart(fy) {
  const m = String(fy || "").match(/^(\d{4})/);
  return m ? parseInt(m[1], 10) : null;
}

export function fyFromDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "Undated";
  const y = parseInt(iso.slice(0, 4), 10);
  const m = parseInt(iso.slice(5, 7), 10);
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String(start + 1).slice(-2)}`;
}

export function formatMoneyLakhs(lakhs, unit = "crores") {
  if (lakhs === null || lakhs === undefined || !Number.isFinite(lakhs)) return "—";
  const sign = lakhs < 0 ? "-" : "";
  const abs = Math.abs(lakhs);
  if (unit === "crores") {
    return `${sign}₹${(abs / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Cr`;
  }
  return `${sign}₹${abs.toLocaleString("en-IN", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} L`;
}

export function formatDateISO(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "Date unclear";
  const d = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

export function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "Expected a JSON object with a company name and filings array." };
  }
  if (!Array.isArray(payload.filings)) {
    return { ok: false, error: "Missing 'filings' array." };
  }
  if (payload.filings.length === 0) {
    return { ok: false, empty: true, error: "No filings found in this dataset." };
  }
  return { ok: true };
}

export function buildCompanyModel(payload) {
  const issues = [];
  const rawFilings = payload.filings;
  const seenExact = new Map();
  const cleaned = [];

  rawFilings.forEach((f, idx) => {
    const item = f && typeof f === "object" ? f : {};
    const dateInfo = normalizeDate(item.filed);
    if (dateInfo.nonStandard) {
      issues.push({
        severity: "medium",
        ref: item.id || `Row ${idx + 1}`,
        title: "Non-standard date format",
        plainMeaning: `Filing ${item.id || idx + 1} wrote "${item.filed}" instead of YYYY-MM-DD.`,
        fix: dateInfo.valid ? `Normalized to ${dateInfo.iso} for chronological order.` : "Excluded from sorting."
      });
    }
    const sig = JSON.stringify({ id: item.id, form: item.form, iso: dateInfo.iso, fy: item.financial_year, rev: item.revenue, prof: item.profit, note: item.note || null });
    if (item.id && seenExact.has(item.id) && seenExact.get(item.id) === sig) {
      issues.push({
        severity: "medium",
        ref: item.id,
        title: "Duplicate filing removed",
        plainMeaning: `Filing ${item.id} (${item.form}, FY ${item.financial_year || "N/A"}) appears twice with identical numbers.`,
        fix: "Kept one canonical copy so totals are not double-counted."
      });
      return;
    }
    if (item.id) seenExact.set(item.id, sig);
    cleaned.push({ ...item, _idx: idx, filed_iso: dateInfo.iso, date_valid: dateInfo.valid });
  });

  const regLoans = cleaned.filter(r => r.form === "Loan registered");
  const repLoans = cleaned.filter(r => r.form === "Loan repaid");
  repLoans.forEach(rep => {
    const match = regLoans.find(reg => reg.lender === rep.lender && reg.amount_inr === rep.amount_inr);
    if (match && rep.filed_iso && match.filed_iso && rep.filed_iso < match.filed_iso) {
      rep._loanConflict = true;
      issues.push({
        severity: "critical",
        ref: `${rep.id} vs ${match.id}`,
        title: "Loan repaid before registration",
        plainMeaning: `₹${((rep.amount_inr || 0) / 1e7).toFixed(2)} Cr loan from ${rep.lender || "lender"} shows repaid on ${formatDateISO(rep.filed_iso)}, before registration on ${formatDateISO(match.filed_iso)}.`,
        fix: "Flagged as a probable year typo and displayed with a warning badge."
      });
    }
  });

  const units = new Set(cleaned.filter(r => r.form === "Accounts" && r.unit).map(r => String(r.unit).toLowerCase().trim()));
  if (units.size > 1) {
    issues.push({
      severity: "high",
      ref: "Accounts filings",
      title: "Mixed currency units",
      plainMeaning: `Filings switch between ${Array.from(units).join(", ")}.`,
      fix: "Normalized all figures to ₹ Lakhs internally with a ₹ Cr / ₹ L switch."
    });
  }

  const accByFY = new Map();
  cleaned.filter(r => r.form === "Accounts" && r.financial_year).forEach(acc => {
    const list = accByFY.get(acc.financial_year) || [];
    list.push(acc);
    accByFY.set(acc.financial_year, list);
  });

  const canonical = [];
  accByFY.forEach((list, fy) => {
    list.sort((a, b) => (a.filed_iso || "").localeCompare(b.filed_iso || ""));
    if (list.length > 1) {
      const latest = list[list.length - 1];
      const earlier = list[0];
      latest._superseded = earlier;
      canonical.push(latest);
      issues.push({
        severity: "info",
        ref: `${earlier.id} → ${latest.id}`,
        title: `Revised accounts for FY ${fy}`,
        plainMeaning: `Original ${earlier.id} was later revised by ${latest.id}.`,
        fix: `Used ${latest.id} for charts while keeping ${earlier.id} in the timeline.`
      });
    } else {
      canonical.push(list[0]);
    }
  });

  canonical.sort((a, b) => (fyStart(a.financial_year) || 0) - (fyStart(b.financial_year) || 0));

  const series = canonical.map(acc => {
    const rawRevL = toLakhs(acc.revenue, acc.unit);
    const rawProfL = toLakhs(acc.profit, acc.unit);
    return {
      fy: acc.financial_year,
      id: acc.id,
      filed_iso: acc.filed_iso,
      unit: acc.unit || "lakhs",
      note: acc.note || null,
      rawRevL,
      rawProfL,
      adjRevL: rawRevL,
      adjProfL: rawProfL,
      suspectedUnitError: false,
      superseded: acc._superseded || null
    };
  });

  for (let i = 1; i < series.length - 1; i++) {
    const prev = series[i - 1].rawRevL;
    const curr = series[i].rawRevL;
    const next = series[i + 1].rawRevL;
    if (curr > 0 && prev > 0 && next > 0 && curr / prev < 0.05 && next / curr > 20) {
      series[i].suspectedUnitError = true;
      series[i].adjRevL = curr * 100;
      series[i].adjProfL = (series[i].rawProfL || 0) * 100;
      issues.push({
        severity: "critical",
        ref: series[i].id,
        title: `Likely 100× unit typo in FY ${series[i].fy}`,
        plainMeaning: `Revenue is ${series[i].rawRevL} ${series[i].unit} between ${formatMoneyLakhs(prev, "crores")} and ${formatMoneyLakhs(next, "crores")}.`,
        fix: "Auto-adjusted 100× by default; toggleable in the chart toolbar."
      });
    }
  }

  const yearsNum = series.map(s => fyStart(s.fy)).filter(Number.isFinite);
  const missingFYs = [];
  if (yearsNum.length >= 2) {
    for (let y = Math.min(...yearsNum); y <= Math.max(...yearsNum); y++) {
      if (!yearsNum.includes(y)) missingFYs.push(`${y}-${String(y + 1).slice(-2)}`);
    }
  }
  missingFYs.forEach(fy => {
    issues.push({
      severity: "high",
      ref: `FY ${fy}`,
      title: `Missing accounts for FY ${fy}`,
      plainMeaning: `No annual accounts filing exists for FY ${fy}.`,
      fix: "Shown as an explicit gap instead of interpolating."
    });
  });

  const arFYs = new Set(cleaned.filter(r => r.form === "Annual return" && r.financial_year).map(r => r.financial_year));
  const missingAR = series.map(s => s.fy).filter(fy => !arFYs.has(fy));
  if (missingAR.length > 0) {
    issues.push({
      severity: "info",
      ref: "Annual returns",
      title: `Annual returns missing for ${missingAR.length} year(s)`,
      plainMeaning: `No annual return recorded for FY ${missingAR.join(", ")}.`,
      fix: "Only displayed shareholder counts where filings exist."
    });
  }

  const inc = cleaned.find(r => r.form === "Incorporation");
  const directors = new Set(inc?.directors || []);
  cleaned
    .filter(r => r.form === "Director left" || r.form === "Director joined")
    .sort((a, b) => (a.filed_iso || "").localeCompare(b.filed_iso || ""))
    .forEach(ev => {
      if (ev.form === "Director left") directors.delete(ev.name);
      if (ev.form === "Director joined") directors.add(ev.name);
    });

  const latestAR = [...cleaned]
    .filter(r => r.form === "Annual return" && Number.isFinite(Number(r.shareholders)))
    .sort((a, b) => (b.filed_iso || "").localeCompare(a.filed_iso || ""))[0];

  return {
    company: payload.company || "Unnamed Company",
    note: payload.note || "",
    rawCount: rawFilings.length,
    cleanCount: cleaned.length,
    cleaned,
    series,
    missingFYs,
    issues,
    currentDirectors: Array.from(directors),
    latestShareholders: latestAR ? { count: latestAR.shareholders, fy: latestAR.financial_year } : null
  };
}
