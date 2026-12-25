import { extractText, getDocumentProxy } from 'unpdf';
import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

dotenv.config();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const searchCache = new Map();
const CACHE_TTL_MS = 20 * 60 * 1000;
let rateCache = { rate: 278, updatedAt: 0 };

const HEALTHCARE_KEYWORDS = [
  'HIPAA', 'EHR', 'EMR', 'Epic', 'eClinicalWorks', 'Practice Fusion',
  'Athenahealth', 'Kareo', 'SimplePractice', 'Availity', 'Waystar',
  'SOAP Notes', 'HPI', 'ROS', 'CPT', 'ICD-10', 'ICD-10-CM', 'HCPCS',
  'CMS-1500', 'ERA/EOB', 'Denial Management', 'A/R Follow-Up',
  'Prior Authorization', 'Eligibility', 'Telehealth', 'Patient Intake',
  'RCM', 'Medical Terminology', 'Scheduling', 'Modifier 25', 'E/M'
];

const EHR_LIST = [
  'Epic', 'eClinicalWorks', 'Practice Fusion', 'Athenahealth',
  'SimplePractice', 'Kareo', 'Availity', 'Waystar', 'CoverMyMeds', '3M Encoder'
];

function stripHtml(html = '') {
  return String(html)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSalaryRange(minVal, maxVal) {
  const minN = Number(minVal || 0);
  const maxN = Number(maxVal || minN || 0);
  if (!minN || minN <= 0) return { rateMin: null, rateMax: null, salaryText: 'Salary Not Listed' };
  if (minN >= 15000) {
    const rateMin = Math.round(minN / 2080);
    const rateMax = Math.round(maxN / 2080);
    return { rateMin, rateMax, salaryText: `$${minN.toLocaleString()}/yr` };
  }
  if (minN >= 8 && minN <= 250) {
    return { rateMin: Math.round(minN), rateMax: Math.round(maxN), salaryText: `$${Math.round(minN)}–$${Math.round(maxN)}/hr` };
  }
  return { rateMin: null, rateMax: null, salaryText: 'Salary Not Listed' };
}

function detectCategory(title = '', desc = '') {
  const text = `${title} ${desc}`.toLowerCase();
  if (text.includes('scribe') || text.includes('scribing') || text.includes('soap note')) return 'Medical Scribing';
  if (text.includes('medical cod') || text.includes('cpc') || text.includes('icd-10')) return 'Medical Coding';
  if (text.includes('prior auth') || text.includes('eligibility')) return 'Prior Authorization';
  if (text.includes('virtual medical assistant') || text.includes('vma') || text.includes('patient intake')) return 'Virtual Medical Assistant';
  if (text.includes('billing') || text.includes('rcm') || text.includes('revenue cycle') || text.includes('denial') || text.includes('claims')) return 'Medical Billing';
  return 'Remote Healthcare';
}

function detectEligibility(location = '', desc = '') {
  const text = `${location} ${desc}`.toLowerCase();
  if (text.includes('pakistan')) return { eligibility: 'pakistan', countries: ['worldwide', 'pakistan'] };
  if (/\b(us only|u\.s\. only|united states only|must reside in the u\.s\.|us residents only)\b/i.test(text) &&
      !/worldwide|anywhere|global|international/i.test(text)) {
    return { eligibility: 'us-only', countries: ['usa', 'united states', 'us'] };
  }
  return { eligibility: 'worldwide', countries: ['worldwide', 'pakistan', 'india', 'philippines', 'usa'] };
}

function extractKeywords(text = '') {
  const lower = text.toLowerCase();
  const found = HEALTHCARE_KEYWORDS.filter(k => lower.includes(k.toLowerCase()));
  return found.length ? found.slice(0, 7) : ['HIPAA', 'EHR', 'Remote Healthcare', 'Documentation'];
}

function extractEhr(text = '') {
  const lower = text.toLowerCase();
  const found = EHR_LIST.filter(e => lower.includes(e.toLowerCase()));
  return found.length ? found.join(', ') : 'EHR / Telehealth Platforms';
}

function isHealthcareRelated(title = '', desc = '', category = '') {
  const text = `${title} ${desc} ${category}`.toLowerCase();
  return /\b(health|medical|clinic|patient|scribe|billing|coding|rcm|hipaa|ehr|emr|telehealth|nurse|pharma|dental|care|revenue cycle|prior auth|insurance|coder|healthcare)\b/.test(text);
}

function scoreJobRelevance(job) {
  let score = 0;
  if (job.prioritySource === 'jsearch') score += 50;
  const t = `${job.title} ${job.category}`.toLowerCase();
  if (/\b(billing|scribe|scribing|coder|coding|virtual medical assistant|vma|prior auth|rcm|revenue cycle|claims|denial|intake)\b/.test(t)) score += 30;
  if (/\b(physician|md|oncology|surgeon|psychiatrist)\b/.test(t)) score -= 25;
  if (isHealthcareRelated(job.title, job.description, job.category)) score += 10;
  return score;
}

async function fetchJSearch(query, locationFilter) {
  const apiKey = process.env.JSEARCH_API_KEY;
  if (!apiKey) return [];
  const geoHint = locationFilter === 'pakistan' ? ' Pakistan remote' : ' USA remote';
  const url = `https://api.openwebninja.com/jsearch/search-v2?query=${encodeURIComponent(query + geoHint)}&page=1&num_pages=1&date_posted=month`;
  const res = await fetch(url, { headers: { 'x-api-key': apiKey }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const json = await res.json();

  return (json.data || []).map(item => {
    const cleanDesc = stripHtml(item.job_description || '');
    const rawLoc = [item.job_city, item.job_state, item.job_country].filter(Boolean).join(', ');
    const loc = item.job_is_remote ? `Remote (${rawLoc || 'Flexible'})` : (rawLoc || 'Remote');
    const elig = detectEligibility(loc, cleanDesc);
    let rateMin = null, rateMax = null;
    if (item.job_min_salary && item.job_salary_period === 'HOUR') {
      rateMin = Math.round(item.job_min_salary);
      rateMax = Math.round(item.job_max_salary || item.job_min_salary);
    } else if (item.job_min_salary && item.job_salary_period === 'YEAR') {
      const parsed = parseSalaryRange(item.job_min_salary, item.job_max_salary);
      rateMin = parsed.rateMin; rateMax = parsed.rateMax;
    }
    return {
      id: `js-${item.job_id}`,
      prioritySource: 'jsearch',
      title: item.job_title || 'Remote Healthcare Role',
      company: item.employer_name || 'Healthcare Employer',
      category: detectCategory(item.job_title, cleanDesc),
      rateMin, rateMax,
      salaryText: item.job_salary_string || (rateMin ? `$${rateMin}–$${rateMax}/hr` : 'Salary Not Listed'),
      location: loc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(cleanDesc),
      applyUrl: item.job_apply_link || item.job_google_link || 'https://www.linkedin.com/jobs/',
      source: item.job_publisher || 'Google Jobs',
      postedAt: item.job_posted_at || 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  });
}

async function fetchJooble(query, locationFilter) {
  const apiKey = process.env.JOOBLE_API_KEY;
  if (!apiKey) return [];
  const loc = locationFilter === 'pakistan' ? 'Pakistan' : 'Remote';
  const res = await fetch(`https://jooble.org/api/${apiKey}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keywords: query, location: loc, page: '1' }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return [];
  const json = await res.json();
  return (json.jobs || []).slice(0, 20).map(item => {
    const cleanDesc = stripHtml(item.snippet || '');
    const jobLoc = item.location || 'Remote';
    const elig = detectEligibility(jobLoc, cleanDesc);
    return {
      id: `joo-${item.id || Math.random().toString(36).slice(2)}`,
      title: item.title || 'Remote Role', company: item.company || 'Employer via Jooble',
      category: detectCategory(item.title, cleanDesc), rateMin: null, rateMax: null,
      salaryText: item.salary || 'Salary Not Listed', location: jobLoc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(cleanDesc), applyUrl: item.link,
      source: item.source || 'Jooble', postedAt: item.updated ? String(item.updated).split('T')[0] : 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  });
}

async function fetchAdzuna(query) {
  const appId = process.env.ADZUNA_APP_ID, appKey = process.env.ADZUNA_APP_KEY;
  if (!appId || !appKey) return [];
  const url = `https://api.adzuna.com/v1/api/jobs/us/search/1?app_id=${encodeURIComponent(appId)}&app_key=${encodeURIComponent(appKey)}&what=${encodeURIComponent(query + ' remote')}&results_per_page=20&content-type=application/json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const json = await res.json();
  return (json.results || []).map(item => {
    const cleanDesc = stripHtml(item.description || ''), loc = item.location?.display_name || 'Remote (US)';
    const elig = detectEligibility(loc, cleanDesc), sal = parseSalaryRange(item.salary_min, item.salary_max);
    return {
      id: `adz-${item.id}`, title: item.title || 'Healthcare Role', company: item.company?.display_name || 'Adzuna Employer',
      category: detectCategory(item.title, cleanDesc), ...sal,
      location: loc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(cleanDesc), applyUrl: item.redirect_url,
      source: 'Adzuna', postedAt: item.created ? item.created.split('T')[0] : 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  });
}

async function fetchTheMuse(filterTerm) {
  const res = await fetch('https://www.themuse.com/api/public/jobs?category=Healthcare&page=1', { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const json = await res.json(), term = filterTerm.toLowerCase();
  return (json.results || []).map(item => {
    const cleanDesc = stripHtml(item.contents || ''), loc = (item.locations || []).map(l => l.name).join(', ') || 'Remote / US';
    const elig = detectEligibility(loc, cleanDesc);
    return {
      id: `muse-${item.id}`, title: item.name || 'Healthcare Role', company: item.company?.name || 'Healthcare Employer',
      category: detectCategory(item.name, cleanDesc), rateMin: null, rateMax: null, salaryText: 'Salary Not Listed',
      location: loc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(cleanDesc),
      applyUrl: item.refs?.landing_page || 'https://www.themuse.com/jobs', source: 'The Muse',
      postedAt: item.publication_date ? item.publication_date.split('T')[0] : 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  }).filter(j => !term || term.includes('all') || `${j.title} ${j.description}`.toLowerCase().includes(term.split(' ')[0]) || isHealthcareRelated(j.title, j.description, j.category));
}

async function fetchHimalayas(query) {
  const res = await fetch(`https://himalayas.app/jobs/api/search?q=${encodeURIComponent(query)}&sort=recent`, { headers: { 'User-Agent': 'MEDcore-MENTORs-Portal/1.0' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const json = await res.json();
  return (json.jobs || []).slice(0, 20).map(item => {
    const cleanDesc = stripHtml(item.description || item.excerpt || '');
    const loc = (item.locationRestrictions && item.locationRestrictions.length) ? `Remote (${item.locationRestrictions.join(', ')})` : 'Remote (Worldwide)';
    const elig = detectEligibility(loc, cleanDesc), sal = parseSalaryRange(item.minSalary, item.maxSalary);
    return {
      id: `him-${item.guid || item.slug || Math.random().toString(36).slice(2)}`,
      title: item.title || 'Remote Role', company: item.companyName || 'Remote Company',
      category: detectCategory(item.title, cleanDesc), ...sal,
      location: loc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(cleanDesc),
      applyUrl: item.applicationLink || `https://himalayas.app/jobs/${item.slug || ''}`,
      source: 'Himalayas', postedAt: item.pubDate ? new Date(item.pubDate * 1000).toLocaleDateString() : 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  });
}

async function fetchRemotive(query) {
  const res = await fetch(`https://remotive.com/api/remote-jobs?search=${encodeURIComponent(query)}&limit=20`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const json = await res.json();
  return (json.jobs || []).map(item => {
    const cleanDesc = stripHtml(item.description || ''), loc = `Remote (${item.candidate_required_location || 'Worldwide'})`;
    const elig = detectEligibility(loc, cleanDesc);
    return {
      id: `rem-${item.id}`, title: item.title || 'Remote Role', company: item.company_name || 'Remote Company',
      category: detectCategory(item.title, cleanDesc), rateMin: null, rateMax: null, salaryText: item.salary || 'Salary Not Listed',
      location: loc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(cleanDesc), applyUrl: item.url,
      source: 'Remotive', postedAt: item.publication_date ? item.publication_date.split('T')[0] : 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  });
}

async function fetchJobicy(tag) {
  const cleanTag = tag.split(/\s+/)[0].replace(/[^a-zA-Z0-9-]/g, '');
  const base = 'https://jobicy.com/api/v2/remote-jobs?count=25';
  const url = cleanTag.length >= 3 ? `${base}&tag=${encodeURIComponent(cleanTag)}` : base;
  let res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok && cleanTag.length >= 3) res = await fetch(base, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const json = await res.json();
  return (json.jobs || []).map(item => {
    const cleanDesc = stripHtml(item.jobDescription || item.jobExcerpt || ''), loc = `Remote (${item.jobGeo || 'Anywhere'})`;
    const elig = detectEligibility(loc, cleanDesc), sal = parseSalaryRange(item.annualSalaryMin || item.salaryMin, item.annualSalaryMax || item.salaryMax);
    return {
      id: `jobicy-${item.id}`, title: item.jobTitle || 'Remote Role', company: item.companyName || 'Remote Company',
      category: detectCategory(item.jobTitle, cleanDesc), ...sal,
      location: loc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(cleanDesc), applyUrl: item.url,
      source: 'Jobicy', postedAt: item.pubDate ? String(item.pubDate).split(' ')[0] : 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  });
}

async function fetchRemoteOK(filterTerm) {
  const res = await fetch('https://remoteok.com/api', { headers: { 'User-Agent': 'MEDcore-Job-Finder/1.0' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return [];
  const arr = await res.json();
  if (!Array.isArray(arr)) return [];
  const term = filterTerm.toLowerCase().split(' ')[0];
  return arr.slice(1, 80).map(item => {
    const cleanDesc = stripHtml(item.description || ''), loc = item.location ? `Remote (${item.location})` : 'Remote (Worldwide)';
    const elig = detectEligibility(loc, cleanDesc), sal = parseSalaryRange(item.salary_min, item.salary_max);
    return {
      id: `rok-${item.id}`, title: item.position || 'Remote Role', company: item.company || 'Remote Company',
      category: detectCategory(item.position, cleanDesc), ...sal,
      location: loc, eligibility: elig.eligibility, eligibleCountries: elig.countries,
      ehr: extractEhr(cleanDesc), keywords: extractKeywords(`${cleanDesc} ${(item.tags || []).join(' ')}`),
      applyUrl: item.url || item.apply_url || 'https://remoteok.com', source: 'Remote OK',
      postedAt: item.date ? String(item.date).split('T')[0] : 'Recently',
      description: cleanDesc.slice(0, 340) + (cleanDesc.length > 340 ? '...' : ''),
    };
  }).filter(j => isHealthcareRelated(j.title, j.description, j.category) || (term && `${j.title} ${j.description}`.toLowerCase().includes(term)));
}

app.get('/api/jobs', async (req, res) => {
  try {
    const role = String(req.query.role || '').trim();
    const custom = String(req.query.custom || '').trim();
    const keyword = String(req.query.keyword || '').trim();
    const location = String(req.query.location || 'all').trim();

    const isAllMode = !custom && (!role || role === 'all');
    const jsearchQuery = isAllMode
      ? `(medical billing OR medical scribe OR medical coding OR virtual medical assistant) ${keyword}`.trim()
      : `${custom || role} ${keyword}`.trim();
    const simpleQuery = isAllMode ? 'medical' : `${custom || role} ${keyword}`.trim();

    const cacheKey = `${jsearchQuery.toLowerCase()}|${location}`;
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
      return res.json({ jobs: cached.data, cached: true, hasJSearch: Boolean(process.env.JSEARCH_API_KEY) });
    }

    const tasks = [
      fetchJSearch(jsearchQuery, location), fetchJooble(simpleQuery, location),
      fetchAdzuna(simpleQuery), fetchTheMuse(simpleQuery), fetchHimalayas(simpleQuery),
      fetchRemotive(simpleQuery), fetchJobicy(simpleQuery), fetchRemoteOK(simpleQuery),
    ];
    if (isAllMode) tasks.push(fetchHimalayas('healthcare'), fetchRemotive('healthcare'));

    const results = await Promise.allSettled(tasks);
    const combined = results.filter(r => r.status === 'fulfilled').flatMap(r => r.value);

    const seen = new Set();
    const uniqueJobs = [];
    for (const job of combined) {
      if (!job || !job.title) continue;
      const dedupeKey = `${job.title}-${job.company}`.toLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      uniqueJobs.push(job);
    }

    uniqueJobs.sort((a, b) => scoreJobRelevance(b) - scoreJobRelevance(a));

    searchCache.set(cacheKey, { time: Date.now(), data: uniqueJobs });
    res.json({ jobs: uniqueJobs, cached: false, hasJSearch: Boolean(process.env.JSEARCH_API_KEY) });
  } catch (err) {
    console.error('Job search error:', err);
    res.status(500).json({ error: 'Failed to search live jobs.', jobs: [] });
  }
});

app.get('/api/rate', async (req, res) => {
  try {
    if (Date.now() - rateCache.updatedAt < 6 * 60 * 60 * 1000) return res.json({ usdToPkr: rateCache.rate });
    const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(5000) });
    if (r.ok) { const d = await r.json(); if (d?.rates?.PKR) rateCache = { rate: Math.round(d.rates.PKR), updatedAt: Date.now() }; }
  } catch {}
  res.json({ usdToPkr: rateCache.rate });
});


app.post('/api/parse-pdf', express.raw({ type: '*/*', limit: '15mb' }), async (req, res) => {
  try {
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Empty PDF file.' });
    const pdf = await getDocumentProxy(new Uint8Array(req.body));
    const { totalPages, text } = await extractText(pdf, { mergePages: true });
    try { await pdf.destroy?.(); } catch {}
    const cleanText = String(text || '').trim();
    if (!cleanText) {
      return res.status(422).json({ error: 'This PDF is a scanned image (no selectable text). Please copy-paste your CV text or save as .TXT.' });
    }
    res.json({ text: cleanText, totalPages });
  } catch (err) {
    console.error('Server PDF parse error:', err);
    res.status(500).json({ error: 'PDF could not be read (' + (err?.message || 'unsupported format') + ').' });
  }
});
app.listen(PORT, () => console.log(`MEDcore MENTORs Job Finder running at http://localhost:${PORT}`));