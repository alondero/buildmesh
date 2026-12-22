package dev.buildmesh.remote

import android.content.Context
import android.content.ContextWrapper
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.graphics.toColorInt
import androidx.core.view.WindowCompat

interface MeshPalette {
    val background: Color
    val surface: Color
    val overlay: Color
    val card: Color
    val cardHover: Color
    val input: Color
    val selection: Color
    val borderStrong: Color
    val borderDefault: Color
    val borderSubtle: Color
    val text: Color
    val secondary: Color
    val muted: Color
    val accent: Color
    val accentRest: Color
    val onAccent: Color
    val violet: Color
    val violetStrong: Color
    val violetStrongDim: Color
    val green: Color
    val amber: Color
    val red: Color
    val accentStrong: Color
    val greenStrong: Color
    val amberStrong: Color
    val redStrong: Color
    val attentionRing: Color
    val approveBorder: Color
    val rejectBorder: Color
}

object DarkMeshColors : MeshPalette {
    override val background = Color(0xff0a0a0e)
    override val surface = Color(0xff131318)
    override val overlay = Color(0xff1c1c24)
    override val card = Color(0xff1a1a21)
    override val cardHover = Color(0xff21212a)
    override val input = Color(0xff0e0e13)
    override val selection = Color(0xff1a2a3a)
    override val borderStrong = Color.White.copy(alpha = 0.14f)
    override val borderDefault = Color.White.copy(alpha = 0.07f)
    override val borderSubtle = Color.White.copy(alpha = 0.05f)
    override val text = Color(0xffe2e8f0)
    override val secondary = Color(0xff94a3b8)
    override val muted = Color(0xff8690a0)
    override val accent = Color(0xff00d4ff)
    override val accentRest = accent.copy(alpha = 0.80f)
    override val onAccent = Color(0xff0a0a0e)
    override val violet = Color(0xff8b5cf6)
    override val violetStrong = Color(0xffc4b5fd)
    override val violetStrongDim = violetStrong.copy(alpha = 0.15f)
    override val green = Color(0xff22c55e)
    override val amber = Color(0xfff59e0b)
    override val red = Color(0xffef4444)
    override val accentStrong = Color(0xff00d4ff)
    override val greenStrong = Color(0xff22c55e)
    override val amberStrong = Color(0xfff59e0b)
    override val redStrong = Color(0xffef4444)
    override val attentionRing = amber.copy(alpha = 0.40f)
    override val approveBorder = green.copy(alpha = 0.50f)
    override val rejectBorder = red.copy(alpha = 0.50f)
}

object LightMeshColors : MeshPalette {
    override val background = Color(0xfffafafa)
    override val surface = Color(0xffffffff)
    override val overlay = Color(0xffffffff)
    override val card = Color(0xfff5f5f7)
    override val cardHover = Color(0xffebebed)
    override val input = Color(0xffffffff)
    override val selection = Color(0xffcce8ff)
    override val borderStrong = Color.Black.copy(alpha = 0.37f)
    override val borderDefault = Color.Black.copy(alpha = 0.17f)
    override val borderSubtle = Color.Black.copy(alpha = 0.08f)
    override val text = Color(0xff0f172a)
    override val secondary = Color(0xff475569)
    override val muted = Color(0xff5b6471)
    override val accent = Color(0xff0891b2)
    override val accentRest = accent.copy(alpha = 0.80f)
    override val onAccent = Color(0xff0a0a0e)
    override val violet = Color(0xff7c3aed)
    override val violetStrong = Color(0xff5b21b6)
    override val violetStrongDim = violetStrong.copy(alpha = 0.15f)
    override val green = Color(0xff16a34a)
    override val amber = Color(0xffd97706)
    override val red = Color(0xffdc2626)
    override val accentStrong = Color(0xff155e75)
    override val greenStrong = Color(0xff166534)
    override val amberStrong = Color(0xff92400e)
    override val redStrong = Color(0xff991b1b)
    override val attentionRing = amber.copy(alpha = 0.40f)
    override val approveBorder = green.copy(alpha = 0.50f)
    override val rejectBorder = red.copy(alpha = 0.50f)
}

private var activePalette: MeshPalette by mutableStateOf(DarkMeshColors)

object MeshColors {
    val background: Color get() = activePalette.background
    val surface: Color get() = activePalette.surface
    val overlay: Color get() = activePalette.overlay
    val card: Color get() = activePalette.card
    val cardHover: Color get() = activePalette.cardHover
    val input: Color get() = activePalette.input
    val selection: Color get() = activePalette.selection
    val borderStrong: Color get() = activePalette.borderStrong
    val borderDefault: Color get() = activePalette.borderDefault
    val borderSubtle: Color get() = activePalette.borderSubtle
    val text: Color get() = activePalette.text
    val secondary: Color get() = activePalette.secondary
    val muted: Color get() = activePalette.muted
    val accent: Color get() = activePalette.accent
    val accentRest: Color get() = activePalette.accentRest
    val onAccent: Color get() = activePalette.onAccent
    val violet: Color get() = activePalette.violet
    val violetStrong: Color get() = activePalette.violetStrong
    val violetStrongDim: Color get() = activePalette.violetStrongDim
    val green: Color get() = activePalette.green
    val amber: Color get() = activePalette.amber
    val red: Color get() = activePalette.red
    val accentStrong: Color get() = activePalette.accentStrong
    val greenStrong: Color get() = activePalette.greenStrong
    val amberStrong: Color get() = activePalette.amberStrong
    val redStrong: Color get() = activePalette.redStrong
    val attentionRing: Color get() = activePalette.attentionRing
    val approveBorder: Color get() = activePalette.approveBorder
    val rejectBorder: Color get() = activePalette.rejectBorder

    fun apply(palette: MeshPalette) {
        activePalette = palette
    }

    fun status(status: String): Color = statusColour(status, activePalette)

    fun statusText(status: String): Color = statusTextColour(status, activePalette)
}

private data class StatusSlot(val graphic: (MeshPalette) -> Color, val text: (MeshPalette) -> Color)

private val statusSlots = listOf(
    StatusSlot({ it.accent }, { it.accentStrong }),
    StatusSlot({ it.secondary }, { it.secondary }),
    StatusSlot({ it.muted }, { it.muted }),
    StatusSlot({ it.amber }, { it.amberStrong }),
    StatusSlot({ it.red }, { it.redStrong }),
    StatusSlot({ it.green }, { it.greenStrong }),
    StatusSlot({ it.violet }, { it.violetStrong }),
)

private fun statusSlot(status: String): StatusSlot {
    val hex = Color(MeshStatusTable.resolve(status).hex)
    return statusSlots.firstOrNull { it.graphic(DarkMeshColors) == hex } ?: error("No palette colour matches status $status")
}

internal fun statusColour(status: String, palette: MeshPalette): Color = statusSlot(status).graphic(palette)

internal fun statusTextColour(status: String, palette: MeshPalette): Color = statusSlot(status).text(palette)

object MeshTypeScale {
    val body = 13
    val cardTitle = 15
    val textField = 16
    val metadata = 12
    val metadataSmall = 11
    val microLabel = 10
}

private val MeshSwatchHexes = listOf(
    0xff38bdf8, 0xfffbbf24, 0xff34d399, 0xfffb7185,
    0xffa78bfa, 0xfffb923c, 0xff22d3ee, 0xfff472b6,
)

fun meshSwatchColor(meshId: Long, color: String?): Color {
    if (!color.isNullOrBlank()) {
        runCatching { return Color(color.toColorInt()) }
    }
    val size = MeshSwatchHexes.size
    return Color(MeshSwatchHexes[((meshId % size).toInt() + size) % size])
}

@OptIn(ExperimentalTextApi::class)
val Geist = FontFamily(
    listOf(FontWeight.Normal, FontWeight.Medium, FontWeight.SemiBold, FontWeight.Bold, FontWeight.ExtraBold).map { weight ->
        Font(R.font.geist, weight = weight, variationSettings = FontVariation.Settings(FontVariation.weight(weight.weight)))
    },
)

private fun textStyle(size: Int, lineHeight: Int, weight: FontWeight = FontWeight.Normal) =
    TextStyle(fontFamily = Geist, fontWeight = weight, fontSize = size.sp, lineHeight = lineHeight.sp)

private val BuildmeshTypography = Typography(
    displayLarge = textStyle(40, 48, FontWeight.SemiBold),
    displayMedium = textStyle(32, 40, FontWeight.SemiBold),
    displaySmall = textStyle(28, 36, FontWeight.SemiBold),
    headlineLarge = textStyle(28, 36, FontWeight.SemiBold),
    headlineMedium = textStyle(24, 32, FontWeight.SemiBold),
    headlineSmall = textStyle(22, 28, FontWeight.SemiBold),
    titleLarge = textStyle(MeshTypeScale.textField, 22, FontWeight.SemiBold),
    titleMedium = textStyle(MeshTypeScale.cardTitle, 20, FontWeight.SemiBold),
    titleSmall = textStyle(MeshTypeScale.cardTitle, 20, FontWeight.Medium),
    bodyLarge = textStyle(MeshTypeScale.textField, 22),
    bodyMedium = textStyle(MeshTypeScale.body, 18),
    bodySmall = textStyle(MeshTypeScale.metadata, 16),
    labelLarge = textStyle(MeshTypeScale.cardTitle, 20, FontWeight.Medium),
    labelMedium = textStyle(MeshTypeScale.metadataSmall, 16, FontWeight.Medium),
    labelSmall = textStyle(MeshTypeScale.microLabel, 14, FontWeight.Medium),
)

@Composable
fun buildmeshTextFieldColors() = OutlinedTextFieldDefaults.colors(
    focusedContainerColor = MeshColors.input, unfocusedContainerColor = MeshColors.input,
    disabledContainerColor = MeshColors.input, errorContainerColor = MeshColors.input,
    unfocusedBorderColor = MeshColors.borderDefault,
)

@Composable
fun buildmeshButtonColors() = ButtonDefaults.buttonColors(
    containerColor = MeshColors.accentRest,
    contentColor = MeshColors.onAccent,
    disabledContainerColor = MeshColors.cardHover,
    disabledContentColor = MeshColors.muted,
)

@Composable
fun buildmeshSecondaryButtonColors() = ButtonDefaults.outlinedButtonColors(
    contentColor = MeshColors.secondary,
    disabledContentColor = MeshColors.muted,
)

@Composable
fun buildmeshTonalButtonColors() = ButtonDefaults.buttonColors(
    containerColor = MeshColors.cardHover,
    contentColor = MeshColors.text,
    disabledContainerColor = MeshColors.card,
    disabledContentColor = MeshColors.muted,
)

@Composable
fun buildmeshSelectorColors() = ButtonDefaults.outlinedButtonColors(
    containerColor = MeshColors.input,
    contentColor = MeshColors.text,
    disabledContainerColor = MeshColors.input,
    disabledContentColor = MeshColors.muted,
)

@Composable
fun buildmeshSelectorBorder() = BorderStroke(1.dp, MeshColors.borderDefault)

private fun colourScheme(palette: MeshPalette, light: Boolean): ColorScheme {
    val base = if (light) lightColorScheme() else darkColorScheme()
    return base.copy(
        primary = palette.accent, onPrimary = palette.onAccent,
        primaryContainer = palette.selection, onPrimaryContainer = palette.accent,
        inversePrimary = palette.onAccent,
        secondary = palette.accent, onSecondary = palette.onAccent,
        secondaryContainer = palette.selection, onSecondaryContainer = palette.accent,
        tertiary = palette.violet, onTertiary = palette.text,
        tertiaryContainer = palette.card, onTertiaryContainer = palette.text,
        background = palette.background,
        surface = palette.surface, surfaceVariant = palette.card,
        onBackground = palette.text, onSurface = palette.text,
        onSurfaceVariant = palette.secondary,
        surfaceTint = Color.Transparent,
        inverseSurface = palette.text, inverseOnSurface = palette.background,
        surfaceDim = palette.background, surfaceBright = palette.cardHover,
        surfaceContainerLowest = palette.background, surfaceContainerLow = palette.surface,
        surfaceContainer = palette.surface, surfaceContainerHigh = palette.overlay,
        surfaceContainerHighest = palette.card,
        outline = palette.borderStrong, outlineVariant = palette.borderSubtle,
        error = palette.red, onError = palette.background,
        errorContainer = palette.red.copy(alpha = 0.10f), onErrorContainer = palette.redStrong,
        scrim = Color.Black,
    )
}

internal fun meshSystemBarStyle(light: Boolean): SystemBarStyle =
    if (light) SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
    else SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)

private fun findActivity(context: Context?): ComponentActivity? {
    var current = context
    while (current is ContextWrapper) {
        if (current is ComponentActivity) return current
        current = current.baseContext
    }
    return current as? ComponentActivity
}

@Composable
fun BuildmeshTheme(content: @Composable () -> Unit) {
    val context = LocalContext.current
    val store = remember(context) { DisplayPreferencesStore(context) }
    var settings by remember { mutableStateOf(store.read()) }
    val systemDark = isSystemInDarkTheme()
    val light = isLightTheme(settings.theme, systemDark)
    val palette: MeshPalette = if (light) LightMeshColors else DarkMeshColors
    val scheme = colourScheme(palette, light)
    val currentDensity = LocalDensity.current
    val scaledDensity = Density(
        density = currentDensity.density,
        fontScale = currentDensity.fontScale * (settings.textScalePercent / 100f),
    )
    val update: (DisplaySettings) -> Unit = remember(store) {
        { next ->
            val normalised = next.copy(textScalePercent = normaliseTextScale(next.textScalePercent))
            store.write(normalised)
            settings = normalised
        }
    }
    val view = LocalView.current
    SideEffect {
        MeshColors.apply(palette)
        findActivity(view.context)?.let { activity ->
            activity.enableEdgeToEdge(
                statusBarStyle = meshSystemBarStyle(light),
                navigationBarStyle = meshSystemBarStyle(light),
            )
            activity.window.decorView.setBackgroundColor(palette.background.toArgb())
            WindowCompat.getInsetsController(activity.window, view).apply {
                isAppearanceLightStatusBars = light
                isAppearanceLightNavigationBars = light
            }
        }
    }
    CompositionLocalProvider(
        LocalDensity provides scaledDensity,
        LocalDisplaySettings provides settings,
        LocalDisplaySettingsController provides update,
        LocalReducedMotion provides settings.reducedMotion,
        LocalLightTheme provides light,
    ) {
        MaterialTheme(
            colorScheme = scheme,
            typography = BuildmeshTypography,
            shapes = Shapes(
                extraSmall = RoundedCornerShape(10.dp),
                small = RoundedCornerShape(8.dp),
                medium = RoundedCornerShape(10.dp),
                large = RoundedCornerShape(12.dp),
                extraLarge = RoundedCornerShape(12.dp),
            ),
            content = content,
        )
    }
}
