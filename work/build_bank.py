"""Merge the local Math II collection with the pinned three-paper question bank."""
import json
import re
import shutil
from collections import defaultdict
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen
from zipfile import ZipFile

REV = '7cbcab90f3d3229a2605160443e4e55511cd8ac7'
REPO = 'PondFish-me/fish.888.moe'
TOPICS = Path(__file__).with_name('bank_topics.json')
FIGURE = re.compile(r'(?<=\()assets/figures/([\w.-]+\.(?:png|jpg|svg))(?=\))')


def build_bank(source, papers, contents, chapters, output):
    if source is None:
        with TemporaryDirectory() as folder:
            archive = Path(folder)/'papers.zip'
            with urlopen(f'https://codeload.github.com/{REPO}/zip/{REV}', timeout=90) as response, archive.open('wb') as f:
                shutil.copyfileobj(response, f)
            with ZipFile(archive) as z:
                for name in z.namelist():
                    if re.fullmatch(r'[\w.\-]+/(data/数学[一二三]/数学[一二三]_\d{4}\.json|assets/figures/[\w.-]+\.(png|jpg|svg))', name):
                        z.extract(name, folder)
            return build_bank(next(archive.parent.glob('*/data')).parent, papers, contents, chapters, output)

    taxonomy = json.loads(TOPICS.read_text())
    chapters.update(taxonomy['chapters'])
    by_id = defaultdict(list)
    for stream, code in [('二', 2), ('一', 1), ('三', 3)]:
        folder = source/'data'/('数学'+stream)
        for year in range(1987, 2027):
            doc = json.loads((folder/f'数学{stream}_{year}.json').read_text())
            assert doc['paper']=='数学'+stream and doc['year']==year
            for n, q in enumerate(doc['questions'], 1):
                assert (q['year'],q['paper'],q['index'])==(year,'数学'+stream,n)
                by_id[q['id']].append((code,year,n,q))

    # The 2026 release assigned separate IDs to common questions in each paper.
    common_2026 = {
        90203:(90101,90302), 90205:(90103,), 90206:(90303,), 90208:(90105,),
        90209:(90305,), 90210:(90307,), 90211:(90313,), 90212:(90112,),
        90216:(90315,), 90218:(90318,), 90219:(90117,90319), 90222:(90121,90321),
        90110:(90310,), 90116:(90316,), 90122:(90322,),
    }
    for canonical, duplicates in common_2026.items():
        for duplicate in duplicates:
            by_id[canonical].extend(by_id.pop(duplicate))

    legacy = {p['year']:p for p in papers}
    extras, aliases = [], {}
    def images(text):
        def image(m):
            src=source/'assets/figures'/m[1]
            dst=output/'练习资源'/'全卷题图'/m[1]
            dst.parent.mkdir(parents=True,exist_ok=True)
            shutil.copyfile(src,dst)
            return '练习资源/全卷题图/'+m[1]
        return FIGURE.sub(image,text or '')
    for uid, rows in by_id.items():
        code,year,n,q=rows[0]
        assert all(y==year for _,y,_,_ in rows)
        refs=[[c,i] for c,_,i,_ in rows]
        paper=legacy.get(year) if code==2 else None
        local = paper and (not paper.get('partial') or year==1996 and n==12)
        if local:
            key=f'{year}-{1 if paper.get("partial") else n}'
            assert key in contents
        else:
            key=f'm{code}-{year}-{n}'
            topic=taxonomy['questions'][str(uid)]
            assert topic in chapters[topic.split('.')[0]]['topics']
            extras.append([key,year,n,q['type'],topic])
            opts=q.get('options') or {}
            letters=list('ABCD') if set(opts)==set('ABCD') else []
            prompt=images(q['stem'])
            options=[images(opts[l]) for l in letters]
            ans=images(q['answer'])
            solution=images(q['analysis'])
            if not ans and solution:
                ans,solution=solution,''
            if '$' not in ans and re.search(r'\\[a-zA-Z]+',ans) and not re.search(r'[一-龥]',ans):
                ans='$'+ans+'$'
            if uid==1212 and not solution:
                solution=r'直线的方向向量 $(-1,3,1)$ 是平面的法向量。代入点 $(1,2,-1)$，得 $-(x-1)+3(y-2)+(z+1)=0$。'
            contents[key]=dict(prompt=prompt,stem=prompt+''.join(f'\n\n({l}) {v}' for l,v in zip(letters,options)),
                               options=options or None,answer=ans,correctOption=ans if ans in letters else None,
                               explanation=solution)
        assert key not in aliases
        aliases[key]=refs
    assert len(aliases)==len(by_id) and set(aliases)==set(contents)
    return {'extra':extras,'refs':aliases}
