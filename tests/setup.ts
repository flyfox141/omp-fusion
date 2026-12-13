// Pin the locale for the whole run: the acceptance shell uses LANG=zh_CN.UTF-8, which would
// localize tool errors (`只读文件系统`) while the suite asserts the English text. The plugin's
// own copy follows `language: "zh"` in fusion.json alone, never the locale. Spawned tools inherit these values.
process.env.LANG = 'en_US.UTF-8'
process.env.LC_ALL = 'en_US.UTF-8'
