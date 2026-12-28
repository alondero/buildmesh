package dev.buildmesh.remote

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.serialization.json.*
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.roundToInt

private fun JsonObject.decimal(key: String) = (this[key] as? JsonPrimitive)?.doubleOrNull
private fun JsonObject.optionalText(key: String) = text(key).ifEmpty { null }
private fun usageTime(value: String): String = runCatching {
    DateTimeFormatter.ofLocalizedDateTime(java.time.format.FormatStyle.SHORT)
        .withLocale(Locale.getDefault()).withZone(ZoneId.systemDefault()).format(Instant.parse(value))
}.getOrDefault(value)

private val UsageColumnsMinWidth = 640.dp

/**
 * The desktop's provider usage meters.
 *
 * The list refreshes by pulling down, and the app-bar action stays the
 * shared recovery affordance; a failed read keeps its own Retry, above the
 * fold, so the screen never needs a scroll to recover.
 */
@Composable
fun UsageScreen(api: BuildmeshApi, vm: BuildmeshViewModel) {
    val state by vm.state.collectAsState()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val refresh = remember(api) { ListingRefresh() }
    var rows by remember(api) { mutableStateOf<List<JsonObject>?>(null) }
    var error by remember(api) { mutableStateOf("") }
    var loading by remember(api) { mutableStateOf(true) }
    var started by remember(api) { mutableStateOf(false) }
    LaunchedEffect(api, refresh.reload, lifecycle, state.resourceRevision) {
        // Every restart of this effect is a read the user asked for: the pull
        // moves the screen's own counter and the app-bar action moves the
        // shared resource revision. The first load is not one of them, and the
        // lifecycle alone never restarts this effect.
        var force = started
        started = true
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                val fresh = force
                loading = fresh || rows == null
                try {
                    force = false
                    rows = api.get("/api/usage?refresh=$fresh").objects()
                    error = ""
                    refresh.settle()
                } catch (e: CancellationException) { throw e
                } catch (e: Exception) {
                    if (e is ApiException && e.sessionRejected) { vm.unauthorized(); return@repeatOnLifecycle }
                    error = friendlyError(e)
                    refresh.settle()
                } finally { loading = false }
                force = false
                delay(60_000)
            }
        }
    }
    Column(Modifier.fillMaxSize()) {
        Box(Modifier.fillMaxWidth()) {
            Text("Provider usage on your desktop", color = MeshColors.secondary, modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp))
            if (loading && !refresh.refreshing) LinearProgressIndicator(Modifier.fillMaxWidth().align(Alignment.TopCenter).testTag("usage-progress"))
        }
        if (error.isNotEmpty()) {
            ErrorBanner(error + if (rows != null) " — showing last known data" else "") { error = "" }
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.End) {
                MeshTextButton(enabled = !loading, onClick = { refresh.request() }) { Text("Retry") }
            }
        }
        PullToRefreshList(refresh, Modifier.weight(1f).fillMaxWidth()) {
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (rows == null) {
                    if (loading) CenterNote(message = "Loading usage…")
                    else CenterNote("Could not load usage", "Pull down or tap the refresh icon to try again.")
                } else if (rows!!.isEmpty()) CenterNote("No usage meters available", "Enable providers and sign in on the desktop.")
                BoxWithConstraints {
                    val columns = if (maxWidth >= UsageColumnsMinWidth && rows.orEmpty().size > 1) 2 else 1
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        repeat(columns) { column ->
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                rows.orEmpty().filterIndexed { index, _ -> index % columns == column }.forEach { UsageCard(it) }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun UsageResetChip(resetsAt: String?, modifier: Modifier = Modifier) {
    if (resetsAt.isNullOrEmpty()) return
    val resetMs = parseUsageInstantMs(resetsAt) ?: return
    var now by remember(resetsAt) { mutableLongStateOf(System.currentTimeMillis()) }
    val duration = formatUsageResetDurationMs(resetMs, now) ?: return
    val countdown = "resets in $duration"
    LaunchedEffect(resetsAt, now) {
        delay(((resetMs - now) % 60_000L) + 1L)
        now = System.currentTimeMillis()
    }
    val absolute = usageTime(resetsAt)
    Row(
        modifier = modifier
            .testTag("usage-reset")
            .heightIn(min = 18.dp)
            .clip(RoundedCornerShape(6.dp))
            .border(1.dp, MeshColors.borderSubtle, RoundedCornerShape(6.dp))
            .background(MeshColors.card)
            .padding(horizontal = 4.dp)
            .semantics(mergeDescendants = true) { contentDescription = "$countdown, at $absolute" },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        Icon(
            Icons.Default.Schedule,
            contentDescription = null,
            tint = MeshColors.muted,
            modifier = Modifier.size(10.dp),
        )
        Text(
            duration,
            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Normal, fontFeatureSettings = "tnum"),
            color = MeshColors.muted,
            maxLines = 1,
        )
    }
}

@Composable
private fun UsageValue(text: String, color: Color = MeshColors.text) {
    Text(text, style = MaterialTheme.typography.bodyMedium.copy(fontFeatureSettings = "tnum"),
        color = color, textAlign = TextAlign.End, maxLines = 1)
}

@Composable
private fun UsageRow(label: String, value: String, resetsAt: String? = null, color: Color = MeshColors.text) {
    Row(
        Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label,
            color = MeshColors.secondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Spacer(Modifier.width(12.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            UsageResetChip(resetsAt)
            UsageValue(value, color)
        }
    }
}

@Composable
private fun UsageTrack(percent: Double, color: Color, pace: Double?, showProgress: Boolean) {
    val progress = (percent / 100.0).toFloat().coerceIn(0f, 1f)
    BoxWithConstraints(Modifier.fillMaxWidth().height(12.dp), contentAlignment = Alignment.CenterStart) {
        val track = Modifier.fillMaxWidth().height(8.dp).clip(RoundedCornerShape(4.dp)).background(MeshColors.cardHover)
        Box(
            if (showProgress) track.semantics { progressBarRangeInfo = ProgressBarRangeInfo(progress, 0f..1f) }
            else track,
        ) {
            Box(Modifier.fillMaxHeight().fillMaxWidth(progress).background(color))
        }
        if (pace != null) {
            val fraction = (pace / 100.0).toFloat().coerceIn(0f, 1f)
            val label = "Period ${pace.roundToInt()}% elapsed"
            Box(
                Modifier
                    .offset(x = (maxWidth - 2.dp) * fraction)
                    .width(2.dp)
                    .height(12.dp)
                    .testTag("usage-pace-tick")
                    .clip(RoundedCornerShape(50))
                    .background(MeshColors.text.copy(alpha = 0.8f))
                    .semantics { contentDescription = label },
            )
        }
    }
}

@Composable
private fun UsagePercent(
    label: String,
    value: Double?,
    resetsAt: String?,
    pace: Double?,
    colorize: Boolean = false,
) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        UsageRow(
            label,
            value?.let { String.format(Locale.US, "%.1f%%", it) } ?: "Unavailable",
            resetsAt = resetsAt,
        )
        val color = if (colorize && value != null) {
            when {
                value > 80 -> MeshColors.red
                value > 60 -> MeshColors.amber
                else -> MeshColors.accent
            }
        } else MeshColors.accent
        UsageTrack(value ?: 0.0, color, pace, showProgress = value != null)
    }
}

@Composable
private fun UsageAmountRow(label: String, value: Double?, unit: String) {
    if (value != null) UsageRow(label, formatUsageAmount(value, unit))
}

private fun JsonObject.peakSpans() = arrayAt("peak").map {
    UsagePeakSpan(
        it.decimal("startMinute")?.toLong() ?: 0L,
        it.decimal("endMinute")?.toLong() ?: 0L,
    )
}

@Composable
private fun rememberMinuteClock(): Long {
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(now) {
        delay(60_000L - now % 60_000L + 1L)
        now = System.currentTimeMillis()
    }
    return now
}

@Composable
private fun UsagePeakRow(label: String, state: UsagePeakState, nowMs: Long) {
    val name = if (state.isPeak) "Peak" else "Off-peak"
    val duration = state.changesAtMs?.let { formatUsageResetDurationMs(it, nowMs - nowMs % 60_000L) }
    val next = if (state.isPeak) "off-peak" else "peak"
    val spoken = if (duration == null) "$name hours" else "$name hours, $next in $duration"
    Row(
        Modifier.fillMaxWidth().testTag("usage-peak-row").semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            label,
            color = MeshColors.secondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Text(
            if (duration == null) name else "$name · $duration",
            style = MaterialTheme.typography.labelMedium.copy(
                fontWeight = FontWeight.Normal,
                fontFeatureSettings = "tnum",
            ),
            color = if (state.isPeak) MeshColors.amberStrong else MeshColors.muted,
            maxLines = 1,
            modifier = Modifier
                .clip(RoundedCornerShape(6.dp))
                .border(
                    1.dp,
                    if (state.isPeak) MeshColors.amber.copy(alpha = 0.30f) else MeshColors.borderSubtle,
                    RoundedCornerShape(6.dp),
                )
                .background(if (state.isPeak) MeshColors.amber.copy(alpha = 0.10f) else MeshColors.card)
                .padding(horizontal = 6.dp, vertical = 2.dp)
                .semantics { contentDescription = spoken },
        )
    }
}

@Composable
fun UsageCard(row: JsonObject) {
    val meter = row.objectAt("meter") ?: return
    val usage = meter.objectAt("usage")
    val schedules = if (usage != null && usage.flag("loggedIn") && usage.text("error").isEmpty()) {
        meter.arrayAt("peakHours")
    } else emptyList()
    val peakNow = if (schedules.isEmpty()) 0L else rememberMinuteClock()
    val peaks = schedules.map { it.text("label") to getUsagePeakState(it.peakSpans(), peakNow) }
    val fullyPeak = peaks.isNotEmpty() && peaks.all { it.second.isPeak }
    val container = if (fullyPeak) MeshColors.amber.copy(alpha = 0.10f).compositeOver(MeshColors.surface)
        else MeshColors.surface
    Card(
        colors = CardDefaults.cardColors(containerColor = container),
        border = if (fullyPeak) BorderStroke(1.dp, MeshColors.amber.copy(alpha = 0.30f)) else null,
    ) {
        Column(Modifier.fillMaxWidth().padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(row.text("name"), style = MaterialTheme.typography.titleMedium)
            peaks.forEach { (label, state) -> UsagePeakRow(label, state, peakNow) }
            when {
                !meter.flag("usageTracked") -> Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("Usage not tracked")
                    Text("Buildmesh has no usage integration for ${row.text("name")}.",
                        style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                }
                usage == null -> Text("Unable to load usage data")
                usage.text("error").isNotEmpty() -> Text(usage.text("error"), color = MeshColors.redStrong)
                !usage.flag("loggedIn") -> Text("Sign in or update credentials on the desktop.")
                else -> {
                    val nowMs = System.currentTimeMillis()
                    val windows = usage.arrayAt("windows")
                    windows.forEach { window ->
                        val label = window.text("label")
                        val resetsAt = window.optionalText("resetsAt")
                        UsagePercent(
                            label,
                            window.decimal("usedPercent"),
                            resetsAt,
                            getUsageWindowPacePercent(label, resetsAt, nowMs),
                            colorize = true,
                        )
                    }
                    val balance = usage.objectAt("balance")
                    val balanceRemaining = balance?.decimal("remaining")
                    val balanceSpend = balance?.decimal("monthlySpend")
                    val balanceVisible = balance != null && (
                        (balanceRemaining != null && balanceRemaining != 0.0) || balanceSpend != null
                    )
                    if (balanceVisible) {
                        val currency = balance?.text("currency").orEmpty()
                        if (balanceRemaining != null && balanceRemaining != 0.0) {
                            UsageAmountRow("Balance remaining", balanceRemaining, currency)
                        }
                        if (balanceSpend != null) UsageAmountRow("Spent this month", balanceSpend, currency)
                    }
                    val explicit = usage.arrayAt("meters")
                    explicit.forEach { item ->
                        when (item.text("state")) {
                            "metered", "no_individual_limit" -> item.objectAt("amount")?.let { a ->
                                val unit = a.text("unit")
                                val uncapped = item.text("state") == "no_individual_limit"
                                UsageAmountRow("Amount used", a.decimal("used"), unit)
                                if (uncapped) Text("No individual limit") else {
                                    UsageAmountRow("Limit", a.decimal("limit"), unit)
                                    UsageAmountRow("Remaining", a.decimal("remaining"), unit)
                                }
                                val usedPercent = a.decimal("usedPercent")
                                val resetsAt = a.optionalText("resetsAt")
                                if (usedPercent != null) {
                                    UsagePercent(
                                        "Usage",
                                        usedPercent,
                                        resetsAt,
                                        getUsageAmountPacePercent(resetsAt, nowMs),
                                    )
                                } else {
                                    UsageResetChip(resetsAt, Modifier.padding(top = 4.dp))
                                }
                            }
                            "unlimited" -> UsageRow("Limit", "Unlimited")
                            "managed_externally" -> Text("Managed by ${item.text("platform")}")
                            else -> Text("Unavailable")
                        }
                    }
                    if (windows.isEmpty() && explicit.isEmpty() && !balanceVisible) Text("Unavailable")
                    if (usage.text("detail").isNotEmpty()) Text(usage.text("detail"),
                        style = MaterialTheme.typography.bodySmall, color = MeshColors.secondary)
                }
            }
            meter.decimal("cachedAt")?.let { cachedAt ->
                Text(
                    "Last known value · ${formatUsageRelativeAge((cachedAt * 1000).toLong(), System.currentTimeMillis())}",
                    style = MaterialTheme.typography.bodySmall,
                    color = MeshColors.secondary,
                )
            }
        }
    }
}
