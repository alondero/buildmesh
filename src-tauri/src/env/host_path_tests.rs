use super::*;

#[test]
fn windows_to_wsl_converts_any_drive_letter() {
    for (drive_letter, drive_path) in [
        ('D', r"D:\Code\MyRepo"),
        ('E', r"E:\proj"),
        ('F', r"F:\src\repo"),
        ('Z', r"Z:\very\deep\nested\dir"),
    ] {
        let expected = format!(
            "/mnt/{}{}",
            drive_letter.to_ascii_lowercase(),
            drive_path[2..].replace('\\', "/")
        );

        assert_eq!(windows_to_wsl(drive_path), expected);
    }

    assert_eq!(windows_to_wsl("D:/Code/MyRepo"), "/mnt/d/Code/MyRepo");

    assert_eq!(windows_to_wsl("d:\\Code\\MyRepo"), "/mnt/d/Code/MyRepo");
}
