const cron = require('node-cron');
const fs = require('fs');
const { getConfig, saveConfig, addToHistory, getHistory, isAlreadyUploaded, isDailyQuotaReached } = require('./store');
const { scanAllSources } = require('./scanner');
const { selectAndOptimizeVideo, buildCandidateMetadata, normalizeModelName } = require('./aiEngine');
const { getDynamicSearchQueries, clearTrendCache } = require('./trendEngine');
const { buildCronFromCadence } = require('./cadence');
const { hasAuthConfigError, describeError } = require('./ytdlp');
const { ensureShortsFormat } = require('./shortsFormatter');
const { applyWatermarkInPlace } = require('./watermark');
const { checkVideoQuality, heuristicQualityCheck } = require('./qualityChecker');
const { createBeatSyncedShort } = require('./beatSyncTranscoder');
const { applyVisualHookInPlace, generateHookText } = require('./visualHook');
const { enhanceForYouTubeShortsInPlace } = require('./localEnhancer');
const { enhanceWithTopazInPlace } = require('./topazEnhancer');
const { getVisualIdentityConfig, getActiveBrandProfile, applyColorGradeInPlace } = require('./visualIdentity');

let candidatePool = [];
function clearCandidatePool() {
  candidatePool = [];
}

let activeCronTask = null;
let isCycleRunning = false;
let cycleStartedAt = 0;
const MAX_CYCLE_DURATION_MS = 4 * 60 * 1000;
let lastBusyNoticeAt = 0;
const liveLogs = [];

function getPipelineBrandProfile() {
  return getActiveBrandProfile(getVisualIdentityConfig());
}

async function applyVisualGradeInPlace(filePath, onProgress) {
  const profile = getPipelineBrandProfile();
  if (!profile || profile.enabled === false) return filePath;
  await applyColorGradeInPlace(filePath, profile.grading, onProgress);
  return filePath;
}

async function applyVisualBrandingInPlace(filePath, onProgress) {
  const profile = getPipelineBrandProfile();
  if (!profile || profile.enabled === false) return filePath;
  const persistent = profile.visibility === 'persistent';
  await applyWatermarkInPlace(filePath, {
    text: `${profile.label} ${profile.brandName}`,
    startTime: profile.startTime,
    duration: persistent ? 58.5 : profile.revealDuration + profile.holdDuration + profile.exitDuration,
    revealDuration: persistent ? 0.05 : profile.revealDuration,
    holdDuration: persistent ? 58.35 : profile.holdDuration,
    wipeDuration: persistent ? 0.1 : profile.exitDuration,
    opacity: profile.opacity,
    yPosition: profile.customPosition?.y || 0.82,
    brand: profile
  }, onProgress);
  return filePath;
}

function addLog(msg, type = 'info') {
  const timestamp = new Date().toLocaleTimeString();
  const entry = { timestamp, message: msg, type };
  liveLogs.push(entry);
  if (liveLogs.length > 200) liveLogs.shift();
  console.log(`[AutoPilot ${timestamp}] ${msg}`);
  return entry;
}

function getRecentLogs() {
  return [...liveLogs];
}

/**
 * Executes a single complete Auto-Pilot curation & upload cycle
 */
async function runAutoPilotCycle({ ytDlpPath, downloadFn, uploadFn, oauth2Client, onEvent }) {
  if (isCycleRunning) {
    if (Date.now() - cycleStartedAt > MAX_CYCLE_DURATION_MS) {
      console.warn('[AutoPilot] Previous cycle exceeded timeout (4m); resetting lock.');
      addLog('⚠️ Previous cycle timed out; resetting lock for new run.', 'warning');
      isCycleRunning = false;
    } else {
      const msg = 'Auto-Pilot cycle is already in progress. Please wait.';
      // With a short cadence this repeats every tick; surface it at most once a minute.
      if (Date.now() - lastBusyNoticeAt > 60 * 1000) {
        lastBusyNoticeAt = Date.now();
        addLog(msg, 'warning');
        onEvent?.('warning', { message: msg });
      } else {
        console.log('[AutoPilot] Cycle still running; skipping this tick.');
      }
      return { ok: false, message: msg };
    }
  }

  isCycleRunning = true;
  cycleStartedAt = Date.now();
  let downloadedFile = null;

  try {
    const notify = (type, message, extra = {}) => {
      addLog(message, type);
      onEvent?.(type, { message, ...extra });
    };

    notify('info', '🚀 Starting AI Auto-Pilot cycle...');

    // 1. Verify YouTube authentication & pre-flight token health
    if (!oauth2Client?.credentials?.access_token && !oauth2Client?.credentials?.refresh_token) {
      throw new Error('YouTube is not authenticated. Please click "Connect YouTube" in the UI first.');
    }

    try {
      if (typeof oauth2Client?.getAccessToken === 'function') {
        await oauth2Client.getAccessToken();
      }
    } catch (authErr) {
      if (/invalid_grant/i.test(authErr.message)) {
        throw new Error('YouTube authorization has expired or was revoked (invalid_grant). Please re-connect YouTube at http://localhost:3000/auth/google');
      }
      console.warn('[AutoPilot] ⚠️ Auth token pre-check note:', authErr.message);
    }

    const config = getConfig();

    // 1b. Check Daily API Quota Budget Guard
    const quotaStatus = isDailyQuotaReached(config.maxDailyUploads || 5);
    if (quotaStatus.reached) {
      const quotaNotice = `🛑 Daily upload quota limit reached (${quotaStatus.count}/${quotaStatus.limit} uploads today). Pausing to preserve YouTube API quota until midnight Pacific Time (PT).`;
      notify('warning', quotaNotice);
      return { ok: true, message: quotaNotice, quotaReached: true };
    }

    const maxCandidates = config.maxCandidates || 12;
    const staticSources = [...(config.sources || [])];

    const automaticDiscovery = config.autoTrending !== false;
    if (staticSources.length === 0 && !automaticDiscovery) {
      throw new Error('Turn on automatic discovery or add a topic or video link.');
    }

    // ── Calculate Target Percentage & Under-representation Deficit ──────────
    let totalAssignedPct = 0;
    staticSources.forEach(s => {
      s.percentage = Number(s.percentage || s.weight || 0);
      totalAssignedPct += s.percentage;
    });
    if (totalAssignedPct <= 0 && staticSources.length > 0) {
      const equalShare = Math.round(100 / staticSources.length);
      staticSources.forEach(s => { s.percentage = equalShare; });
      totalAssignedPct = 100;
    }

    const pastUploads = getHistory().filter(h => h.status === 'uploaded');
    const recentUploads = pastUploads.slice(0, 20);
    const sourceUploadCounts = {};
    for (const h of recentUploads) {
      const srcName = h.sourceName || h.sourceTitle || '';
      const matched = staticSources.find(s => s.name === srcName || s.url === srcName || (h.sourceUrl && h.sourceUrl.includes(s.url)));
      const key = matched ? matched.name : (srcName || 'Unknown');
      sourceUploadCounts[key] = (sourceUploadCounts[key] || 0) + 1;
    }

    const totalRecent = Math.max(1, recentUploads.length);
    const sourcePriorityBoost = {};
    const underrepresentedSources = [];

    staticSources.forEach(s => {
      const count = sourceUploadCounts[s.name] || 0;
      const actualPct = (count / totalRecent) * 100;
      const targetPct = totalAssignedPct > 0 ? (s.percentage / totalAssignedPct) * 100 : 25;
      const deficit = targetPct - actualPct; // positive means under-represented!
      sourcePriorityBoost[s.name] = deficit;
      if (deficit > 3) {
        underrepresentedSources.push(`"${s.name}" (Target: ${Math.round(targetPct)}%, Recent: ${Math.round(actualPct)}%)`);
      }
    });

    if (underrepresentedSources.length > 0) {
      notify('info', `⚖️ Target Content Balancing: Prioritizing under-represented source(s): ${underrepresentedSources.join(', ')}`);
    }

    // Filter in-memory candidate pool against uploaded history
    candidatePool = candidatePool.filter(c => !isAlreadyUploaded(c.id) && !isAlreadyUploaded(c.url));
    let freshCandidates = [];

    if (candidatePool.length >= 3) {
      notify('info', `⚡ Candidate Pool: Utilizing ${candidatePool.length} pre-discovered candidates (0ms instant selection)...`);
      freshCandidates = [...candidatePool];
    } else {
      // 2. Discover trending topics AND scan configured sources concurrently
      if (staticSources.length) notify('info', `Scanning ${staticSources.length} configured source(s)...`);

      const trendPromise = automaticDiscovery
        ? getDynamicSearchQueries({
            model: normalizeModelName(config.geminiModel || 'opencode/glm-5.3-flash-free'),
            count: 3,
            nicheFocus: config.nicheFocus,
            sources: staticSources
          })
        : Promise.resolve([]);

      const staticScanPromise = staticSources.length
        ? scanAllSources(staticSources, ytDlpPath, 8)
        : Promise.resolve({ candidates: [], errors: [] });

      const [dynamicQueries, staticScan] = await Promise.all([trendPromise, staticScanPromise]);

      // Apply priority boost and percentage weights to static candidates
      staticScan.candidates.forEach(c => {
        const boost = sourcePriorityBoost[c.sourceName] || 0;
        c.priorityBoost = boost * 3; // Boost under-represented categories
        const matched = staticSources.find(s => s.name === c.sourceName || s.url === c.sourceName);
        if (matched) {
          c.sourcePercentage = matched.percentage;
        }
      });

      // 3. Scan discovered trending topics only if static candidates are sparse to keep selection immediate
      const scanErrors = [...staticScan.errors];
      let trendCandidates = [];
      const freshStaticCount = staticScan.candidates.filter(c => !isAlreadyUploaded(c.id) && !isAlreadyUploaded(c.url)).length;

      if (dynamicQueries.length > 0 && freshStaticCount < 4) {
        const dynamicSources = dynamicQueries.map(q => ({
          type: 'keyword',
          url: q,
          name: `🔥 Trend: ${q}`,
          percentage: 15
        }));

        notify('info', `Searching Instagram, X, and Facebook for videos across ${dynamicSources.length} topics...`);
        const trendScan = await scanAllSources(dynamicSources, ytDlpPath, 6);
        scanErrors.push(...trendScan.errors);
        trendCandidates = trendScan.candidates;
      }

      // Rank candidates: Prioritize custom sources with highest deficit / weight
      const seenIds = new Set();
      const rankedStatic = [...staticScan.candidates].sort((a, b) => (b.priorityBoost || 0) - (a.priorityBoost || 0));
      const mergedCandidates = [];

      // Add static candidates first (respecting target source percentages)
      for (const c of rankedStatic) {
        if (!seenIds.has(c.id)) {
          seenIds.add(c.id);
          mergedCandidates.push(c);
        }
      }

      // Complement with trending candidates (up to maxCandidates pool)
      for (const c of trendCandidates) {
        if (!seenIds.has(c.id) && mergedCandidates.length < maxCandidates + 4) {
          seenIds.add(c.id);
          mergedCandidates.push(c);
        }
      }

      let candidates = mergedCandidates.slice(0, Math.max(maxCandidates, 12));

      if (candidates.length === 0) {
        // Invalidate the trend cache so old queries don't keep repeating in a loop
        clearTrendCache();

        // If auto-trending is enabled, immediately fetch fresh trending topics and retry scan
        if (automaticDiscovery) {
          notify('info', '🔄 Sources exhausted: clearing trend cache and fetching brand-new trending topics...');
          try {
            const freshQueries = await getDynamicSearchQueries({
              model: normalizeModelName(config.geminiModel || 'opencode/glm-5.3-flash-free'),
              count: 5,
              forceRefresh: true,
              nicheFocus: config.nicheFocus,
              sources: staticSources
            });

            if (freshQueries && freshQueries.length > 0) {
              const freshSources = freshQueries.map(q => ({
                type: 'keyword',
                url: q,
                name: `🔥 Trend: ${q}`
              }));
              notify('info', `🔍 Scanning ${freshSources.length} fresh trending topic(s)...`);
              const freshScan = await scanAllSources(freshSources, ytDlpPath, maxCandidates);
              candidates = freshScan.candidates;
              scanErrors.push(...freshScan.errors);
            }
          } catch (freshErr) {
            console.warn('[AutoPilot] Fresh trend retry error:', freshErr.message);
          }
        }

        if (candidates.length === 0) {
          if (scanErrors.length > 0) {
            const actionable = scanErrors.find(e => hasAuthConfigError(e.error));
            const detail = actionable
              ? describeError(actionable.error)
              : `${scanErrors.length} source(s) failed. First error: ${String(scanErrors[0].error).slice(0, 200)}`;
            notify('error', `❌ No candidates: all ${scanErrors.length} source scan(s) failed. ${detail}`);
            return { ok: false, error: detail };
          }
          notify('warning', '⚠️ No new, un-uploaded candidate shorts found. Trend cache cleared for next cycle.');
          return { ok: true, message: 'No new candidate videos found' };
        }
      }

      if (scanErrors.length > 0) {
        const actionable = scanErrors.some(e => hasAuthConfigError(e.error));
        notify('warning', `⚠️ ${scanErrors.length} source(s) failed to scan${actionable ? ' (yt-dlp authentication/cookie problem — check the .env settings)' : ''}.`);
      }

      // Strictly filter out any candidates that have already been uploaded or processed
      freshCandidates = candidates.filter(c => !isAlreadyUploaded(c.id) && !isAlreadyUploaded(c.url));
      if (freshCandidates.length === 0 && candidates.length > 0) {
        notify('info', 'All scanned candidate shorts have already been uploaded previously. Waiting for next cycle.');
        return { ok: true, message: 'All candidate videos already uploaded' };
      }

      // Store in candidate pool for rapid successive cycles
      candidatePool = [...freshCandidates];
    }

    notify('info', `📋 Found ${freshCandidates.length} candidate shorts for evaluation.`);

    // 3. AI Evaluation & Quality Validation Loop
    const modelToUse = normalizeModelName(config.geminiModel || 'opencode/nemotron-3.5-super-vl-free');
    let remainingCandidates = [...freshCandidates];
    let uploadSuccess = false;
    let cycleResult = null;
    let attempts = 0;
    let downloadFailures = 0;
    let qualityRejections = 0;
    let lastDownloadError = '';
    const maxAttempts = Math.min(3, remainingCandidates.length);

    while (remainingCandidates.length > 0 && attempts < maxAttempts) {
      attempts++;
      let aiDecision = null;
      if (attempts === 1) {
        notify('info', `🧠 Evaluating candidates & crafting viral metadata (attempt ${attempts}/${maxAttempts})...`);
        try {
          aiDecision = await selectAndOptimizeVideo(remainingCandidates, null, modelToUse, {
            sources: staticSources,
            underrepresented: underrepresentedSources,
            nicheFocus: config.nicheFocus
          });
        } catch (aiErr) {
          notify('warning', `⚠️ AI evaluation encountered an issue (${aiErr.message}). Using optimized instant candidate packaging.`);
          while (remainingCandidates.length > 0) {
            try {
              aiDecision = buildCandidateMetadata(remainingCandidates[0]);
              break;
            } catch (candErr) {
              const rejected = remainingCandidates.shift();
              candidatePool = candidatePool.filter(c => c.id !== rejected.id);
              notify('warning', `⚠️ Discarding candidate "${rejected.title}": ${candErr.message}`);
            }
          }
          if (!aiDecision) {
            throw new Error('All candidate videos were rejected by Genre Guard or failed packaging.');
          }
        }
      } else {
        while (remainingCandidates.length > 0) {
          try {
            const nextCandidate = remainingCandidates[0];
            notify('info', `⚡ Immediately selecting next candidate "${nextCandidate.title}" from queue (attempt ${attempts}/${maxAttempts})...`);
            aiDecision = buildCandidateMetadata(nextCandidate);
            break;
          } catch (candErr) {
            const rejected = remainingCandidates.shift();
            candidatePool = candidatePool.filter(c => c.id !== rejected.id);
            notify('warning', `⚠️ Discarding candidate "${rejected.title}": ${candErr.message}`);
          }
        }
        if (!aiDecision) {
          throw new Error('All remaining queue candidates failed packaging or Genre Guard.');
        }
      }
      const winner = aiDecision.selectedCandidate;

      // Remove winner from remaining pool and candidatePool so we don't pick it again this cycle
      remainingCandidates = remainingCandidates.filter(c => c.id !== winner.id);
      candidatePool = candidatePool.filter(c => c.id !== winner.id);

      // Verify winner is not already uploaded before proceeding to download
      if (isAlreadyUploaded(winner.id) || isAlreadyUploaded(winner.url)) {
        notify('warning', `⚠️ "${winner.title}" was already uploaded previously. Skipping duplicate.`);
        continue;
      }

      notify('info', `🎯 Selected candidate: "${winner.title}" [Source: ${winner.sourceName || 'Trending'}] by ${winner.uploader}`);
      notify('info', `💡 AI Reason: ${aiDecision.aiReasoning}`);
      notify('info', `✨ Optimized Title: "${aiDecision.optimizedTitle}"`);

      // 4a. Fast Pre-Download Screen: Catch obvious AI slop/synthetic junk in metadata BEFORE downloading
      const preCheck = heuristicQualityCheck({
        title: `${winner.title} ${aiDecision.optimizedTitle}`,
        description: `${winner.description || ''} ${aiDecision.optimizedDescription}`,
        uploader: winner.uploader
      });

      if (preCheck.decision === 'REJECT') {
        qualityRejections++;
        notify('warning', `🛑 Pre-Download Screen: Rejected "${winner.title}" (${preCheck.reason}). Skipping download.`);
        addToHistory({
          id: winner.id,
          sourceUrl: winner.url,
          sourceTitle: winner.title,
          sourceName: winner.sourceName || winner.uploader,
          uploader: winner.uploader,
          status: 'rejected',
          rejectReason: preCheck.reason,
          privacy: config.privacy || 'private'
        });
        if (remainingCandidates.length > 0 && attempts < maxAttempts) {
          notify('info', `🔄 Evaluating next best candidate from queue...`);
          continue;
        } else {
          break;
        }
      }

      // 4. Download Video (Fast single pass using cached winner metadata, 100% highest resolution stream)
      notify('progress', `📥 Downloading selected video (${winner.url})...`);
      let downloadedResult = null;
      try {
        downloadedResult = await downloadFn(winner.url, (dlMsg) => {
          notify('progress', dlMsg);
        }, winner);
      } catch (dlErr) {
        downloadFailures++;
        lastDownloadError = dlErr.message;
        notify('warning', `⚠️ Download failed for "${winner.title}": ${dlErr.message}. Skipping to next candidate.`);
        addToHistory({
          id: winner.id,
          sourceUrl: winner.url,
          sourceTitle: winner.title,
          sourceName: winner.sourceName || winner.uploader,
          uploader: winner.uploader,
          status: 'failed',
          rejectReason: `Download failed: ${dlErr.message}`,
          privacy: config.privacy || 'private'
        });
        if (remainingCandidates.length > 0 && attempts < maxAttempts) {
          continue;
        } else {
          break;
        }
      }

      const { filePath } = downloadedResult;
      downloadedFile = filePath;

      // 4b. Strict AI Quality Check (Evaluated directly on downloaded video BEFORE transcoding!)
      notify('progress', `🛡️ Running AI Quality Check on "${winner.title}" (validating content authenticity & filtering AI slop)...`);
      const qualityResult = await checkVideoQuality({
        videoPath: filePath,
        metadata: {
          title: aiDecision.optimizedTitle,
          originalTitle: winner.title,
          description: aiDecision.optimizedDescription,
          uploader: winner.uploader,
          sourceUrl: winner.url
        },
        model: modelToUse,
        onProgress: (qcMsg) => notify('progress', qcMsg)
      });

      if (qualityResult.decision === 'REJECT') {
        qualityRejections++;
        const rejectMsg = `🛑 Video REJECTED by AI Quality Check: ${qualityResult.reason}`;
        notify('warning', rejectMsg);

        // Record in history so it is permanently excluded from future scans
        addToHistory({
          id: winner.id,
          sourceUrl: winner.url,
          sourceTitle: winner.title,
          sourceName: winner.sourceName || winner.uploader,
          uploader: winner.uploader,
          status: 'rejected',
          rejectReason: qualityResult.reason,
          qualityCheck: qualityResult,
          privacy: config.privacy || 'private'
        });

        // Clean up rejected video file before trying next candidate (transcoding was never even started)
        if (downloadedFile && fs.existsSync(downloadedFile)) {
          try {
            fs.unlinkSync(downloadedFile);
            downloadedFile = null;
          } catch { /* ignore */ }
        }

        if (remainingCandidates.length > 0 && attempts < maxAttempts) {
          notify('info', `🔄 Evaluating next best candidate from queue...`);
          continue;
        } else {
          break;
        }
      }

      notify('info', `✅ AI Quality Check passed: ${qualityResult.reason}`);

      let intermediatePath = filePath;

      // 4c. Automated Beat-Sync Phonk Transcoder (Option A: 100% Phonk + 18% SFX Ducking)
      if (config.enableBeatSync === true) {
        try {
          notify('progress', '🎵 Creating beat-synced Short with Phonk mix (100% music + 18% dialogue ducking)...');
          const beatResult = await createBeatSyncedShort(intermediatePath, {}, (msg) => notify('progress', msg));
          if (beatResult?.outputPath && fs.existsSync(beatResult.outputPath)) {
            intermediatePath = beatResult.outputPath;
            downloadedFile = intermediatePath;
            notify('info', `✅ Beat-sync complete with track: "${beatResult.songName}"`);
          }
        } catch (beatErr) {
          console.warn('[AutoPilot] ⚠️ Beat-sync error (continuing with original audio):', beatErr.message);
          notify('warning', `⚠️ Beat-sync skipped: ${beatErr.message}`);
        }
      }

      // 4d. Enforce Strict YouTube Shorts Format (9:16 Vertical, <= 59.5s, EBU R128 Loudness, Seamless Loop)
      notify('progress', '🎨 Verifying video format for YouTube Shorts (9:16 vertical, <= 59.5s, -14 LUFS)...');
      const finalShortPath = await ensureShortsFormat(intermediatePath, (fmtMsg) => {
        notify('progress', fmtMsg);
      }, { enableEndCard: config.enableEndCard === true });
      downloadedFile = finalShortPath;

      // 4e. Apply the selected cinematic grade before overlays are composited.
      try {
        await applyVisualGradeInPlace(finalShortPath, (identityMsg) => notify('progress', identityMsg));
        notify('info', '✅ Cinematic color grade applied.');
      } catch (gradeErr) {
        console.warn('[Autopilot] ⚠️ Color grade failed (continuing with formatted video):', gradeErr.message);
        notify('warning', `⚠️ Color grade could not be applied: ${gradeErr.message}`);
      }

      // 4f. Apply 0-2.5s Dynamic Visual Hook Banner (Upper-third safe zone)
      if (config.enableVisualHook !== false) {
        try {
          const hookText = aiDecision.visualHook || generateHookText({
            title: aiDecision.optimizedTitle,
            character: aiDecision.character,
            franchise: aiDecision.franchise
          });
          notify('progress', `⚡ Applying 0-2.5s visual hook banner: "${hookText}"...`);
          await applyVisualHookInPlace(finalShortPath, {
            text: hookText,
            duration: 2.5,
            yPosition: 0.16
          }, (hkMsg) => notify('progress', hkMsg));
          notify('info', `✅ Visual hook applied: "${hookText}"`);
        } catch (hookErr) {
          console.warn('[Autopilot] ⚠️ Visual hook failed (continuing without):', hookErr.message);
        }
      }

      // 4g. Apply reusable channel identity after the hook.
      try {
        await applyVisualBrandingInPlace(finalShortPath, (identityMsg) => notify('progress', identityMsg));
        notify('info', '✅ Visual Identity Studio branding applied.');
      } catch (identityErr) {
        console.warn('[Autopilot] ⚠️ Branding failed (continuing without):', identityErr.message);
        notify('warning', `⚠️ Branding could not be applied: ${identityErr.message}`);
      }

      if (process.env.ALLOW_PAID_SERVICES === 'true' && config.enableTopazEnhancement === true) {
        try {
          await enhanceWithTopazInPlace(finalShortPath, {
            model: config.topazModel || 'auto',
            resolution: config.topazResolution || '1440x2560',
            title: aiDecision?.optimizedTitle || winner.title,
            niche: config.nicheFocus,
            description: winner.description,
            executable: config.topazCliPath || process.env.TOPAZ_VIDEO_AI_CLI,
            argsTemplate: config.topazArgsTemplate || process.env.TOPAZ_VIDEO_AI_ARGS,
            onProgress: (msg) => notify('progress', msg)
          });
          notify('info', '✅ Topaz Video AI enhancement applied.');
        } catch (topazErr) {
          console.warn('[AutoPilot] Topaz enhancement failed; falling back to local enhancement:', topazErr.message);
          notify('warning', `⚠️ Topaz unavailable: ${topazErr.message}. Using local enhancement instead.`);
          if (config.enableLocalEnhancement !== false) {
            await enhanceForYouTubeShortsInPlace(finalShortPath, (msg) => notify('progress', msg));
          }
        }
      } else if (config.enableLocalEnhancement !== false) {
        try {
          await enhanceForYouTubeShortsInPlace(finalShortPath, (enhanceMsg) => notify('progress', enhanceMsg));
          notify('info', '✅ Local high-quality Shorts enhancement applied.');
        } catch (enhanceErr) {
          console.warn('[AutoPilot] ⚠️ Local enhancement failed (uploading existing render):', enhanceErr.message);
          notify('warning', `⚠️ Local enhancement skipped: ${enhanceErr.message}`);
        }
      }

      // 5. Upload to YouTube
      const publishPrivacy = config.privacy || 'scheduled';
      notify('progress', `📤 Uploading to your YouTube channel (${publishPrivacy})...`);
      let uploadResult = null;
      try {
        uploadResult = await uploadFn(
          finalShortPath,
          {
            title: aiDecision.optimizedTitle,
            description: aiDecision.optimizedDescription,
            questionHook: aiDecision.questionHook,
            privacy: publishPrivacy
          },
          (upMsg) => {
            notify('progress', upMsg);
          }
        );
      } catch (uploadErr) {
        if (uploadErr.isQuotaExceeded || String(uploadErr.message).includes('quota')) {
          const quotaMsg = '🛑 YouTube Daily Upload Quota Exceeded (10,000 units / ~6 uploads per day). YouTube quota resets daily at midnight Pacific Time (PT). Pausing automated publishing.';
          notify('error', quotaMsg);
          return { ok: false, error: quotaMsg, isQuotaExceeded: true };
        }
        throw uploadErr;
      }

      // 6. Record in History
      const historyEntry = {
        id: winner.id,
        sourceUrl: winner.url,
        sourceTitle: winner.title,
        sourceName: winner.sourceName || winner.uploader,
        uploader: winner.uploader,
        newVideoId: uploadResult.videoId,
        newVideoUrl: uploadResult.url,
        newTitle: aiDecision.optimizedTitle,
        aiReasoning: aiDecision.aiReasoning,
        qualityCheck: qualityResult,
        status: 'uploaded',
        privacy: uploadResult.privacy || publishPrivacy,
        publishAt: uploadResult.publishAt || null,
        localFilePath: finalShortPath
      };
      addToHistory(historyEntry);

      const scheduleNotice = uploadResult.publishAt
        ? ` 📅 Held as Private, auto-scheduled to go Public at ${new Date(uploadResult.publishAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
        : '';
      notify('done', `🎉 Successfully curated, validated & uploaded!${scheduleNotice} Link: ${uploadResult.url}`, {
        videoUrl: uploadResult.url,
        videoId: uploadResult.videoId,
        title: aiDecision.optimizedTitle,
        aiReasoning: aiDecision.aiReasoning,
        publishAt: uploadResult.publishAt || null,
        privacy: uploadResult.privacy || publishPrivacy
      });

      uploadSuccess = true;
      cycleResult = {
        ok: true,
        result: uploadResult,
        decision: aiDecision,
        qualityCheck: qualityResult
      };
      break;
    }

    if (!uploadSuccess) {
      let failMsg = `⚠️ No videos uploaded in this cycle.`;
      if (downloadFailures > 0 && qualityRejections === 0) {
        failMsg = `⚠️ Video download failed for all candidates (${downloadFailures} failed). ${lastDownloadError ? `Last error: ${lastDownloadError}` : 'Check cookies/connection.'}`;
      } else if (qualityRejections > 0) {
        failMsg = `⚠️ No candidate video passed the AI Quality Check (${qualityRejections} candidate(s) rejected). No videos uploaded.`;
      }
      notify('warning', failMsg);
      return { ok: false, message: failMsg };
    }

    return cycleResult;
  } catch (err) {
    if (/Genre Guard/i.test(err.message)) {
      candidatePool = [];
    }
    const errorMsg = `❌ Auto-Pilot error: ${err.message}`;
    addLog(errorMsg, 'error');
    onEvent?.('error', { message: errorMsg });
    return { ok: false, error: err.message };
  } finally {
    isCycleRunning = false;
    if (downloadedFile && fs.existsSync(downloadedFile)) {
      try {
        fs.unlinkSync(downloadedFile);
        console.log('[AutoPilot] Cleaned temporary download:', downloadedFile);
      } catch { /* ignore */ }
    }
  }
}

let immediateLoopTimer = null;
let isImmediateLoopRunning = false;

async function runImmediateLoop(cronDeps) {
  if (isImmediateLoopRunning) return;
  isImmediateLoopRunning = true;
  console.log('[AutoPilot] ⚡ Immediate Mode activated: continuous selection and upload with no hard time set.');
  addLog('⚡ Auto-Pilot activated in IMMEDIATE CONTINUOUS mode (no hard time set).', 'info');

  while (isImmediateLoopRunning) {
    const config = getConfig();
    const isImmediate = config.enabled && (config.cadence?.mode === 'immediate' || config.schedule === 'immediate');
    if (!isImmediate) {
      console.log('[AutoPilot] Immediate loop stopped: disabled or cadence changed.');
      isImmediateLoopRunning = false;
      break;
    }

    let cycleResult = null;
    try {
      cycleResult = await runAutoPilotCycle(cronDeps);
    } catch (cycleErr) {
      console.error('[AutoPilot] Error in immediate cycle:', cycleErr.message);
    }

    if (cycleResult && cycleResult.isQuotaExceeded) {
      console.warn('[AutoPilot] Immediate loop paused due to YouTube API daily quota limit.');
      addLog('🛑 Immediate loop paused: YouTube Daily Upload Quota reached (~6 uploads/day). Resumes after quota reset.', 'warning');
      isImmediateLoopRunning = false;
      break;
    }

    const freshConfig = getConfig();
    const stillImmediate = freshConfig.enabled && (freshConfig.cadence?.mode === 'immediate' || freshConfig.schedule === 'immediate');
    if (!stillImmediate) {
      isImmediateLoopRunning = false;
      break;
    }

    // If video was uploaded successfully, trigger next cycle immediately (1s breather).
    // If idle (no new candidates or sources exhausted), pause for 3 minutes to conserve battery
    // and network while letting search results refresh.
    const isSuccess = Boolean(cycleResult && cycleResult.ok && cycleResult.result);
    const delay = isSuccess ? 1000 : 180000;
    if (!isSuccess) {
      console.log('[AutoPilot] 💤 Idle breather: Waiting 3 minutes before next candidate scan to conserve battery and allow fresh content...');
    }
    await new Promise(resolve => {
      immediateLoopTimer = setTimeout(resolve, delay);
    });
  }
}

/**
 * Initializes or updates the node-cron scheduled job
 */
function setupScheduler(cronDeps) {
  if (activeCronTask) {
    activeCronTask.stop();
    activeCronTask = null;
    console.log('[AutoPilot] Stopped previous cron task.');
  }

  const config = getConfig();
  if (!config.enabled) {
    if (immediateLoopTimer) {
      clearTimeout(immediateLoopTimer);
      immediateLoopTimer = null;
    }
    isImmediateLoopRunning = false;
    console.log('[AutoPilot] Auto-Pilot scheduler is currently DISABLED in config.');
    return;
  }

  const isImmediate = config.cadence?.mode === 'immediate' || config.schedule === 'immediate';
  if (isImmediate) {
    if (isImmediateLoopRunning) {
      // Loop already actively running; avoid spawning parallel execution loops
      return;
    }
    console.log('[AutoPilot] ⚡ Immediate Mode active: Starting continuous autonomous publishing loop...');
    runImmediateLoop(cronDeps);
    return;
  }

  // If switching from immediate mode to scheduled cron, clean up timer and flag
  if (immediateLoopTimer) {
    clearTimeout(immediateLoopTimer);
    immediateLoopTimer = null;
  }
  isImmediateLoopRunning = false;

  // Recompute from cadence so saved schedule values stay in sync
  const derived = config.cadence
    ? buildCronFromCadence(config.cadence)
    : { cron: config.schedule || '0 */12 * * *', label: config.scheduleLabel || 'custom' };
  const expression = derived.cron;

  if (!cron.validate(expression)) {
    console.error(`[AutoPilot] Invalid cron expression: "${expression}"`);
    return;
  }

  console.log(`[AutoPilot] ⏰ Scheduler started with schedule: "${expression}" (${derived.label || 'custom'})`);
  addLog(`⏰ Scheduler active with schedule: "${expression}"`);

  activeCronTask = cron.schedule(expression, async () => {
    console.log('[AutoPilot] ⏰ Cron trigger fired! Running automated cycle...');
    await runAutoPilotCycle(cronDeps);
  });
}

module.exports = {
  runAutoPilotCycle,
  setupScheduler,
  getRecentLogs,
  addLog,
  clearCandidatePool,
  isBusy: () => isCycleRunning
};
