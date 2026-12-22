package dev.buildmesh.remote

import java.time.Instant
import java.time.OffsetDateTime
import java.time.YearMonth
import java.time.ZoneOffset
import java.util.Locale

internal const val USAGE_HOUR_MS = 3_600_000L
internal const val USAGE_DAY_MS = 24 * USAGE_HOUR_MS

private data class UsagePeriod(val durationMs: Long, val calendarMonth: Boolean)

internal fun parseUsageInstantMs(value: String?): Long? {
    if (value.isNullOrEmpty()) return null
    return runCatching { OffsetDateTime.parse(value).toInstant().toEpochMilli() }.getOrNull()
}

internal fun formatUsageResetDuration(resetsAt: String?, nowMs: Long): String? =
    parseUsageInstantMs(resetsAt)?.let { formatUsageResetDurationMs(it, nowMs) }

internal fun formatUsageResetDurationMs(resetMs: Long, nowMs: Long): String? {
    val seconds = Math.floorDiv(resetMs - nowMs, 1000L)
    if (seconds <= 0L) return null
    val minutes = seconds / 60
    if (minutes < 1) return "<1m"
    if (minutes < 60) return "${minutes}m"
    val hours = minutes / 60
    if (hours < 24) return "${hours}h" + if (minutes % 60 != 0L) " ${minutes % 60}m" else ""
    val days = hours / 24
    return "${days}d" + if (hours % 24 != 0L) " ${hours % 24}h" else ""
}

internal fun formatUsageResetCountdown(resetsAt: String?, nowMs: Long): String? =
    formatUsageResetDuration(resetsAt, nowMs)?.let { "resets in $it" }

private fun inferUsageBarePeriod(text: String): UsagePeriod? {
    when (text) {
        "5-hour" -> return UsagePeriod(5 * USAGE_HOUR_MS, false)
        "1-hour" -> return UsagePeriod(USAGE_HOUR_MS, false)
        "weekly", "weekly pool" -> return UsagePeriod(7 * USAGE_DAY_MS, false)
        "monthly", "monthly limit" -> return UsagePeriod(30 * USAGE_DAY_MS, true)
        else -> Unit
    }
    Regex("^(\\d+)\\s*(h|d|s)$").matchEntire(text)?.let { match ->
        val value = match.groupValues[1].toLongOrNull() ?: return null
        return when (match.groupValues[2]) {
            "h" -> UsagePeriod(value * USAGE_HOUR_MS, false)
            "d" -> UsagePeriod(value * USAGE_DAY_MS, false)
            "s" -> UsagePeriod(value * 1000L, false)
            else -> null
        }
    }
    val days = Regex("^(\\d+)\\s*-\\s*day\\b").find(text)?.groupValues?.get(1)?.toLongOrNull()
    if (days != null) return UsagePeriod(days * USAGE_DAY_MS, false)
    return null
}

private fun inferUsageWindowPeriod(label: String): UsagePeriod? {
    val text = label.trim().lowercase(Locale.ROOT)
    val cuts = listOf(" — ", " · ").map { separator ->
        val index = text.lastIndexOf(separator)
        if (index == -1) -1 else index + separator.length
    }
    val cut = cuts.max()
    return inferUsageBarePeriod(if (cut >= 0) text.substring(cut) else text)
}

internal fun inferUsageWindowDurationMs(label: String): Long? =
    inferUsageWindowPeriod(label)?.durationMs

private fun previousMonthInstantMs(resetsAtMs: Long): Long {
    val reset = Instant.ofEpochMilli(resetsAtMs).atOffset(ZoneOffset.UTC)
    val previous = YearMonth.of(reset.year, reset.monthValue).minusMonths(1)
    val day = minOf(reset.dayOfMonth, previous.lengthOfMonth())
    return previous.atDay(day).atTime(reset.toLocalTime()).atOffset(ZoneOffset.UTC).toInstant().toEpochMilli()
}

private fun getUsageMonthPacePercent(resetsAtMs: Long, nowMs: Long): Double? {
    val startMs = previousMonthInstantMs(resetsAtMs)
    if (nowMs < startMs || nowMs > resetsAtMs) return null
    return ((nowMs - startMs).toDouble() / (resetsAtMs - startMs).toDouble()) * 100.0
}

internal fun getUsageWindowPacePercent(label: String, resetsAt: String?, nowMs: Long): Double? {
    val period = inferUsageWindowPeriod(label) ?: return null
    val resetsAtMs = parseUsageInstantMs(resetsAt) ?: return null
    if (period.calendarMonth) return getUsageMonthPacePercent(resetsAtMs, nowMs)
    val remaining = resetsAtMs - nowMs
    if (remaining < 0 || remaining > period.durationMs) return null
    return ((period.durationMs - remaining).toDouble() / period.durationMs.toDouble()) * 100.0
}

internal fun getUsageAmountPacePercent(resetsAt: String?, nowMs: Long): Double? {
    val resetsAtMs = parseUsageInstantMs(resetsAt) ?: return null
    return getUsageMonthPacePercent(resetsAtMs, nowMs)
}

private const val USAGE_MINUTE_MS = 60_000L
private const val USAGE_WEEK_MINUTES = 7 * 24 * 60L
private const val USAGE_FIRST_MONDAY_MINUTE = 4 * 24 * 60L

internal data class UsagePeakSpan(val start: Long, val end: Long)

internal data class UsagePeakState(val isPeak: Boolean, val changesAtMs: Long?)

internal fun getUsagePeakState(spans: List<UsagePeakSpan>, nowMs: Long): UsagePeakState {
    val nowMinute = Math.floorDiv(nowMs, USAGE_MINUTE_MS)
    val minuteOfWeek = Math.floorMod(nowMinute - USAGE_FIRST_MONDAY_MINUTE, USAGE_WEEK_MINUTES)
    fun isPeakAt(minute: Long) = spans.any { minute >= it.start && minute < it.end }
    val isPeak = isPeakAt(minuteOfWeek)
    val wait = spans
        .flatMap { listOf(it.start, it.end % USAGE_WEEK_MINUTES) }
        .filter { isPeakAt(it) != isPeak }
        .minOfOrNull { Math.floorMod(it - minuteOfWeek, USAGE_WEEK_MINUTES) }
    return UsagePeakState(isPeak, wait?.let { (nowMinute + it) * USAGE_MINUTE_MS })
}

internal fun formatUsageAmount(value: Double, unit: String): String {
    val formatted = String.format(Locale.US, "%.2f", value)
    return if (Regex("^[A-Z]{3}$").matches(unit)) "$unit $formatted" else "$formatted $unit"
}

internal fun formatUsageRelativeAge(thenMs: Long, nowMs: Long): String {
    val seconds = Math.max(0L, Math.floorDiv(nowMs - thenMs, 1000L))
    if (seconds < 30) return "just now"
    val minutes = seconds / 60
    if (minutes < 60) return "${minutes}m ago"
    val hours = minutes / 60
    if (hours < 24) return "${hours}h ago"
    val days = hours / 24
    return "${days}d ago"
}
