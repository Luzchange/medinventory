package com.medinventory.scanner

import android.content.Context

class Prefs(context: Context) {
    private val store = context.getSharedPreferences("scanner", Context.MODE_PRIVATE)

    val host: String get() = store.getString("host", "").orEmpty()
    val port: Int get() = store.getInt("port", 8765)
    var continuous: Boolean
        get() = store.getBoolean("continuous", true)
        set(value) = store.edit().putBoolean("continuous", value).apply()

    fun saveAddress(host: String, port: Int) = store.edit().putString("host", host).putInt("port", port).apply()
}
