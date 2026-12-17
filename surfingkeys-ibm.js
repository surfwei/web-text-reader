// 普通模式：H 到本行第一个非空白字符，L 到行尾。
api.aceVimMap('H', '^', 'normal');
api.aceVimMap('L', '$', 'normal');

// 可视模式：用同样的 H / L 扩展选区。
api.aceVimMap('H', '^', 'visual');
api.aceVimMap('L', '$', 'visual');

// 插入或可视模式：依次按 j、k 回到普通模式。
api.aceVimMap('jk', '<Esc>', 'insert');
api.aceVimMap('jk', '<Esc>', 'visual');

// 网页链接提示（f）：覆盖默认黄色渐变，不改变提示字母或定位。
api.Hints.style(`
    background: #0f62fe;
    color: #ffffff;
    border: none;
    border-radius: 0;
    box-shadow: 0 2px 6px rgb(0 0 0 / 30%);
    text-shadow: none;
    font-size: 9pt;
    font-weight: 400;
    padding: 1px 3px;
`);

// IBM Carbon 风格：搜索框、列表和状态栏。
settings.theme = `
.sk_theme {
    background: #161616;
    color: #f4f4f4;
}
.sk_theme tbody,
.sk_theme input {
    color: #f4f4f4;
}
.sk_theme .url,
.sk_theme .omnibar_highlight {
    color: #78a9ff;
}
.sk_theme .annotation,
.sk_theme .omnibar_timestamp,
.sk_theme .omnibar_visitcount {
    color: #c6c6c6;
}
.sk_theme #sk_omnibarSearchResult ul li:nth-child(odd) {
    background: #262626;
}
.sk_theme #sk_omnibarSearchResult ul li.focused {
    background: #393939;
    box-shadow: inset 3px 0 #78a9ff;
}
`;
