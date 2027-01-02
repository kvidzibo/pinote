"""Launch a tab nobody asked for just now inside Kitty's event loop, without activating its OS window."""
from kittens.tui.handler import result_handler
from kitty.fast_data_types import current_focused_os_window_id


def main(args):
    pass  # Kitty requires an entry point even for a no-UI kitten.


@result_handler(no_ui=True)
def handle_result(args, answer, target_window_id, boss):
    tab = boss.active_tab
    if tab.os_window_id == current_focused_os_window_id():
        return boss.call_remote_control(None, ('launch', '--keep-focus', *args[1:]))

    # Kitty's --keep-focus would bring this OS window to the front. When another
    # app has focus, reselect only the internal tab before Kitty handles input.
    try:
        return boss.call_remote_control(None, ('launch', *args[1:]))
    finally:
        boss.set_active_tab(tab)
