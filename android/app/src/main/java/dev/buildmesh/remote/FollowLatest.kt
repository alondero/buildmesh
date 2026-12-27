package dev.buildmesh.remote

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.snapshotFlow

private const val LIST_END = 1_000_000

@Composable
internal fun rememberFollowing(list: LazyListState, key: Any? = Unit): MutableState<Boolean> {
    val following = remember(list) { mutableStateOf(true) }
    LaunchedEffect(key) { following.value = true }
    LaunchedEffect(list) {
        snapshotFlow { list.isScrollInProgress to list.canScrollForward }.collect { (scrolling, below) ->
            if (scrolling || !below) following.value = !below
        }
    }
    return following
}

internal suspend fun LazyListState.scrollToEndOf(index: Int) = scrollToItem(index, LIST_END)
