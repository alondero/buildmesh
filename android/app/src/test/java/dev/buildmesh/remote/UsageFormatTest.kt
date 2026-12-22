package dev.buildmesh.remote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class UsageFormatTest {
    private val hour = 3_600_000L
    private val day = 24 * hour
    private val now = Instant.parse("2026-10-05T12:00:00Z").toEpochMilli()
    private fun after(ms: Long) = Instant.ofEpochMilli(now + ms).toString()

    @Test fun resetDurationsUseTheDesktopClockChipWording() {
        val resetNow = Instant.parse("2026-12-09T20:00:00Z").toEpochMilli()
        assertEquals("12m", formatUsageResetDuration("2026-12-09T20:12:30Z", resetNow))
        assertEquals("11m", formatUsageResetDuration("2026-12-09T20:11:30Z", resetNow))
        assertEquals("9d", formatUsageResetDuration("2026-12-18T20:00:00Z", resetNow))
        assertEquals("3h 12m", formatUsageResetDuration("2026-12-09T23:12:30Z", resetNow))
        assertEquals("2d 5h", formatUsageResetDuration("2026-12-12T01:00:00Z", resetNow))
        assertEquals("<1m", formatUsageResetDuration("2026-12-09T20:00:30Z", resetNow))
        assertEquals("resets in 3h 12m", formatUsageResetCountdown("2026-12-09T23:12:30Z", resetNow))
        val resetMs = Instant.parse("2026-12-12T01:00:00Z").toEpochMilli()
        assertEquals("2d 5h", formatUsageResetDurationMs(resetMs, resetNow))
        assertEquals("2d 4h", formatUsageResetDurationMs(resetMs, resetNow + 60 * 60_000L))
        assertNull(formatUsageResetDurationMs(resetNow, resetNow))
    }

    @Test fun resetShowsNothingWhenMissingPastOrUnparsable() {
        assertNull(formatUsageResetDuration(null, now))
        assertNull(formatUsageResetDuration("", now))
        assertNull(formatUsageResetDuration(after(-hour), now))
        assertNull(formatUsageResetDuration("not-a-date", now))
        assertNull(formatUsageResetCountdown("not-a-date", now))
    }

    @Test fun windowDurationMatchesTheDesktopLabelTable() {
        assertEquals(5 * hour, inferUsageWindowDurationMs("5-hour"))
        assertEquals(hour, inferUsageWindowDurationMs("1-hour"))
        assertEquals(24 * hour, inferUsageWindowDurationMs("24h"))
        assertEquals(7 * day, inferUsageWindowDurationMs("Weekly"))
        assertEquals(30 * day, inferUsageWindowDurationMs("Monthly"))
        assertEquals(3 * hour, inferUsageWindowDurationMs("3h"))
        assertEquals(7 * day, inferUsageWindowDurationMs("7d"))
        assertEquals(90_000L, inferUsageWindowDurationMs("90s"))
        assertEquals(7 * day, inferUsageWindowDurationMs("7-day"))
        assertEquals(7 * day, inferUsageWindowDurationMs("7-day Sonnet"))
        assertEquals(7 * day, inferUsageWindowDurationMs("Gemini Models — Weekly"))
        assertEquals(5 * hour, inferUsageWindowDurationMs("Claude and GPT models — 5-hour"))
        assertEquals(5 * hour, inferUsageWindowDurationMs("secondary · 5-hour"))
        assertEquals(7 * day, inferUsageWindowDurationMs("Weekly Pool"))
        assertEquals(30 * day, inferUsageWindowDurationMs("Monthly Limit"))
        for (label in listOf("Fortnightly", "", "hour", "5-hours", "Claude Sonnet 4.6 (Thinking)", "Gemini (all models)", "GPT-OSS 120B", "Grok Build Quota", "Fast Requests", "Display — quarterly")) {
            assertNull(label, inferUsageWindowDurationMs(label))
        }
    }

    @Test fun windowPaceMarksElapsedShareAndHidesUnknownPeriods() {
        assertEquals(22.0, getUsageWindowPacePercent("5-hour", after((3.9 * hour).toLong()), now)!!, 0.1)
        assertEquals(68.6, getUsageWindowPacePercent("Gemini Models — Weekly", after((2.2 * day).toLong()), now)!!, 0.1)
        assertEquals(68.6, getUsageWindowPacePercent("Weekly", after((2.2 * day).toLong()), now)!!, 0.1)
        assertEquals(0.0, getUsageWindowPacePercent("5-hour", after(5 * hour), now)!!, 0.001)
        assertEquals(100.0, getUsageWindowPacePercent("5-hour", after(0), now)!!, 0.001)
        assertEquals(50.0, getUsageWindowPacePercent("Monthly", "2026-11-01T00:00:00Z", Instant.parse("2026-10-16T12:00:00Z").toEpochMilli())!!, 0.1)
        assertEquals(0.0, getUsageWindowPacePercent("Monthly", "2026-11-01T00:00:00Z", Instant.parse("2026-10-01T00:00:00Z").toEpochMilli())!!, 0.001)
        assertNull(getUsageWindowPacePercent("5-hour", null, now))
        assertNull(getUsageWindowPacePercent("5-hour", "not-a-date", now))
        assertNull(getUsageWindowPacePercent("Fortnightly", after(hour), now))
        assertNull(getUsageWindowPacePercent("5-hour", after(-hour), now))
        assertNull(getUsageWindowPacePercent("5-hour", after(6 * hour), now))
    }

    @Test fun amountPaceMarksTheMonthlyPeriod() {
        assertEquals(50.0, getUsageAmountPacePercent("2026-11-01T00:00:00Z", Instant.parse("2026-10-16T12:00:00Z").toEpochMilli())!!, 0.1)
        assertEquals(0.0, getUsageAmountPacePercent("2026-11-01T00:00:00Z", Instant.parse("2026-10-01T00:00:00Z").toEpochMilli())!!, 0.001)
        assertNull(getUsageAmountPacePercent(null, now))
        assertNull(getUsageAmountPacePercent("not-a-date", now))
        assertNull(getUsageAmountPacePercent(after(-hour), now))
        assertNull(getUsageAmountPacePercent(after(62 * day), now))
    }

    @Test fun peakStateFollowsTheUtcWeekAndNamesTheNextChange() {
        val spans = (0L..4L).flatMap { d ->
            listOf(UsagePeakSpan(d * 1440 + 60, d * 1440 + 240), UsagePeakSpan(d * 1440 + 360, d * 1440 + 600))
        }
        fun at(value: String) = Instant.parse(value).toEpochMilli()
        assertEquals(UsagePeakState(true, at("2026-12-21T04:00:00Z")), getUsagePeakState(spans, at("2026-12-21T01:00:00Z")))
        assertEquals(UsagePeakState(false, at("2026-12-21T06:00:00Z")), getUsagePeakState(spans, at("2026-12-21T04:00:30Z")))
        assertEquals(UsagePeakState(false, at("2026-12-28T01:00:00Z")), getUsagePeakState(spans, at("2026-12-25T10:00:00Z")))
        assertEquals(UsagePeakState(false, null), getUsagePeakState(emptyList(), now))
    }

    @Test fun amountsUseCurrencyPrefixAndRelativeAgeMatchesTheDesktop() {
        assertEquals("USD 0.00", formatUsageAmount(0.0, "USD"))
        assertEquals("USD 25.00", formatUsageAmount(25.0, "USD"))
        assertEquals("5.00 credits", formatUsageAmount(5.0, "credits"))
        assertEquals("just now", formatUsageRelativeAge(now - 10_000, now))
        assertEquals("5m ago", formatUsageRelativeAge(now - 5 * 60_000, now))
        assertEquals("3h ago", formatUsageRelativeAge(now - 3 * hour, now))
        assertEquals("3d ago", formatUsageRelativeAge(now - 3 * day, now))
    }
}
