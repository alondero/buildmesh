package dev.buildmesh.remote

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue

@Stable
class HomeListState(filter: HomeFilter = HomeFilter.All, query: String = "", private var desktop: String = "", val list: LazyListState = LazyListState()) {
    var filter by mutableStateOf(filter)
    var query by mutableStateOf(query)

    suspend fun belongTo(identity: String) {
        val another = desktop.isNotEmpty() && desktop != identity
        desktop = identity
        if (!another) return
        filter = HomeFilter.All
        query = ""
        list.scrollToItem(0)
    }

    companion object {
        val Saver = listSaver<HomeListState, Any>(
            save = { listOf(it.filter.name, it.query, it.desktop, it.list.firstVisibleItemIndex, it.list.firstVisibleItemScrollOffset) },
            restore = { HomeListState(HomeFilter.valueOf(it[0] as String), it[1] as String, it[2] as String, LazyListState(it[3] as Int, it[4] as Int)) },
        )
    }
}

@Composable
fun rememberHomeListState(): HomeListState = rememberSaveable(saver = HomeListState.Saver) { HomeListState() }
