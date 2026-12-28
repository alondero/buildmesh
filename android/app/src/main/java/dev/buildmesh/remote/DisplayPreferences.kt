package dev.buildmesh.remote

import android.content.Context
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.core.content.edit

enum class ThemeChoice { System, Light, Dark }

data class DisplaySettings(
    val theme: ThemeChoice = ThemeChoice.System,
    val textScalePercent: Int = TEXT_SCALE_DEFAULT,
    val reducedMotion: Boolean = false,
    val terminalTextSize: Int = TERMINAL_TEXT_DEFAULT,
)

const val TEXT_SCALE_MIN = 100
const val TEXT_SCALE_MAX = 150
const val TEXT_SCALE_STEP = 10
const val TEXT_SCALE_DEFAULT = 100

const val TERMINAL_TEXT_MIN = 8
const val TERMINAL_TEXT_MAX = 22
const val TERMINAL_TEXT_DEFAULT = 13

fun normaliseTextScale(value: Int): Int = value.coerceIn(TEXT_SCALE_MIN, TEXT_SCALE_MAX)

fun isLightTheme(choice: ThemeChoice, systemInDarkTheme: Boolean): Boolean = when (choice) {
    ThemeChoice.System -> !systemInDarkTheme
    ThemeChoice.Light -> true
    ThemeChoice.Dark -> false
}

class DisplayPreferencesStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("display_preferences", Context.MODE_PRIVATE)

    fun read(): DisplaySettings {
        val theme = when (prefs.getString("theme", null)) {
            "light" -> ThemeChoice.Light
            "dark" -> ThemeChoice.Dark
            else -> ThemeChoice.System
        }
        return DisplaySettings(
            theme = theme,
            textScalePercent = normaliseTextScale(prefs.getInt("text_scale_percent", TEXT_SCALE_DEFAULT)),
            reducedMotion = prefs.getBoolean("reduced_motion", false),
            terminalTextSize = prefs.getInt("terminal_text_size", TERMINAL_TEXT_DEFAULT).coerceIn(TERMINAL_TEXT_MIN, TERMINAL_TEXT_MAX),
        )
    }

    fun write(settings: DisplaySettings) {
        prefs.edit(commit = true) {
            putString(
                "theme",
                when (settings.theme) {
                    ThemeChoice.System -> "system"
                    ThemeChoice.Light -> "light"
                    ThemeChoice.Dark -> "dark"
                },
            )
            putInt("text_scale_percent", normaliseTextScale(settings.textScalePercent))
            putBoolean("reduced_motion", settings.reducedMotion)
            putInt("terminal_text_size", settings.terminalTextSize.coerceIn(TERMINAL_TEXT_MIN, TERMINAL_TEXT_MAX))
        }
    }
}

val LocalDisplaySettings = staticCompositionLocalOf { DisplaySettings() }
val LocalDisplaySettingsController = staticCompositionLocalOf<(DisplaySettings) -> Unit> { {} }
val LocalReducedMotion = staticCompositionLocalOf { false }
val LocalLightTheme = staticCompositionLocalOf { false }
