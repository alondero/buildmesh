package dev.buildmesh.remote

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.dp
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker

data class Hinge(val start: Dp, val end: Dp) {
    fun mirrored(width: Dp) = Hinge(width - end, width - start)
}

data class WindowLayout(
    val wide: Boolean = false,
    val short: Boolean = false,
    val listBeside: Boolean = false,
    val hinge: Hinge? = null,
    val height: Dp = Dp.Infinity,
    val start: Dp = 0.dp,
) {
    fun leadingPane(default: Dp, before: Dp): Dp =
        hinge?.let { it.start - start - before }?.takeIf { it >= MinPane } ?: default

    fun paneGap(default: Dp): Dp = hinge?.let { maxOf(default, it.end - it.start) } ?: default
}

private val WideMinWidth = 600.dp
private val ListBesideMinWidth = 840.dp
private val ShortMaxHeight = 480.dp
private val MinPane = 200.dp

internal val NavigationRailWidth = 80.dp

internal val ReadableWidth = 760.dp

fun windowLayout(width: Dp, height: Dp, hinge: Hinge? = null, start: Dp = 0.dp): WindowLayout {
    val wide = width >= WideMinWidth
    val short = height < ShortMaxHeight
    val parted = hinge?.takeIf { wide && it.start - start - NavigationRailWidth >= MinPane && width - it.end >= MinPane }
    return WindowLayout(wide, short, listBeside = !short && (width >= ListBesideMinWidth || parted != null), hinge = parted, height = height, start = start)
}

@Composable
internal fun ColumnPair(beside: Boolean, columnGap: Dp, rowGap: Dp, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Layout(content, modifier) { measurables, constraints ->
        val gap = (if (beside) columnGap else rowGap).roundToPx()
        val width = if (beside) (constraints.maxWidth - gap) / 2 else constraints.maxWidth
        val panes = measurables.map { it.measure(Constraints(minWidth = width, maxWidth = width)) }
        val height = if (beside) panes.maxOf { it.height } else panes.sumOf { it.height } + gap
        layout(constraints.maxWidth, constraints.constrainHeight(height)) {
            var offset = 0
            panes.forEach {
                if (beside) it.placeRelative(offset, 0) else it.placeRelative(0, offset)
                offset += gap + if (beside) width else it.height
            }
        }
    }
}

val LocalWindowLayout = staticCompositionLocalOf { WindowLayout() }

internal val appWindowInsets: WindowInsets
    @Composable get() = WindowInsets.systemBars.union(WindowInsets.displayCutout)

private tailrec fun activityOf(context: Context): Activity? = when (context) {
    is Activity -> context
    is ContextWrapper -> activityOf(context.baseContext)
    else -> null
}

@Composable
internal fun rememberHinge(): Hinge? {
    val context = LocalContext.current
    val density = LocalDensity.current
    val hinge by produceState<Hinge?>(null, context, density) {
        val activity = activityOf(context) ?: return@produceState
        WindowInfoTracker.getOrCreate(activity).windowLayoutInfo(activity).collect { info ->
            value = info.displayFeatures.filterIsInstance<FoldingFeature>()
                .firstOrNull { it.isSeparating && it.orientation == FoldingFeature.Orientation.VERTICAL }
                ?.let { with(density) { Hinge(it.bounds.left.toDp(), it.bounds.right.toDp()) } }
        }
    }
    return hinge
}
