#!/usr/bin/env python3
"""SDD-04 源码静态回归门禁；不替代 Maven、MySQL 和 Chromium 动态验证。"""
import copy
import re
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT=Path(__file__).resolve().parents[1]
mapper=ROOT/'campus-shopping-app/src/main/resources/mybatis/mapper/icatalogquerydao_mapper.xml'

def verify_mapper(mapper_path):
    root=ET.parse(mapper_path).getroot()
    selectors={s.attrib['id']:s for s in root.findall('select')}
    fragments={s.attrib['id']:s for s in root.findall('sql')}

    def query_nodes(element, stack=()):
        # 只沿无条件 include 展开；把 include 放入其他动态分支不能冒充顶层过滤。
        for node in element:
            if node.tag=='if' and node.get('test')=="query!=null and query!=''":
                yield node
            elif node.tag=='include':
                ref=node.get('refid')
                assert ref in fragments and ref not in stack, ('include', ref)
                yield from query_nodes(fragments[ref], (*stack, ref))

    def predicate(name):
        nodes=list(query_nodes(selectors[name]))
        assert len(nodes)==1,(name,len(nodes))
        # 对 MyBatis 动态标签在内的整个 q 过滤分支做结构化对照。
        result=''.join(ET.tostring(nodes[0],encoding='unicode').split())
        assert 'LOCATE' in result and 'LIKE' not in result.upper(),name
        assert 's.spec_key' in result and 's.id' in result,name
        return result

    def is_sort_join_choose(node):
        if node.tag!='choose' or len(node)==0:
            return False
        for child in node:
            if child.tag!='when':
                return False
            if not re.fullmatch(r"sort\s*==\s*'[A-Z_]+'",(child.get('test') or '').strip()):
                return False
            if any(sub.tag!='if' or len(sub)>0 for sub in child):
                return False
            sql=' '.join(''.join(child.itertext()).split())
            match=re.fullmatch(
                r'LEFT\s+JOIN\s*\((.+)\)\s+([a-z_][a-z0-9_]*)\s+ON\s+([a-z_][a-z0-9_]*)\.product_id\s*=\s*p\.id',
                sql,re.IGNORECASE)
            if not match or match.group(2)!=match.group(3):
                return False
            inner=match.group(1).strip()
            depth=0
            for ch in inner:
                if ch=='(':
                    depth+=1
                elif ch==')':
                    depth-=1
                    if depth<0:
                        return False
            if depth!=0:
                return False
            if not re.match(r'^SELECT\s+s\.product_id\s*,',inner,re.IGNORECASE):
                return False
            if not re.search(r'\bGROUP\s+BY\s+s\.product_id$',inner,re.IGNORECASE):
                return False
            if re.search(r'\bUNION\b',inner,re.IGNORECASE):
                return False
        return True

    def complete_filter(name,allow_sort=False):
        select=selectors[name]
        head=select.text or ''
        from_clause=re.search(r'\bFROM\b',head,re.IGNORECASE)
        start_index=0
        if allow_sort and len(select)>0 and is_sort_join_choose(select[0]):
            tail=select[0].tail or ''
            assert from_clause is not None and re.search(r'\bWHERE\b',head,re.IGNORECASE) is None,(name,'无法识别 FROM/排序连接')
            assert re.match(r'\s*WHERE\b',tail,re.IGNORECASE),(name,'排序连接后缺少 WHERE')
            pieces=[head[from_clause.start():],tail]
            start_index=1
        else:
            where=re.search(r'\bWHERE\b',head,re.IGNORECASE)
            assert from_clause is not None and where is not None and from_clause.start()<where.start(),(name,'无法识别 FROM/WHERE')
            pieces=[head[from_clause.start():]]
        includes=[]
        for index,node in enumerate(select[start_index:],start=start_index):
            # 排序 choose 不属于过滤；必须是最后一个动态节点，且仅允许出现在列表查询中。
            sort=(allow_sort and node.tag=='choose' and len(node)>0 and
                  all(child.tag in {'when','otherwise'} and
                      re.match(r'\s*ORDER\s+BY\b',child.text or '',re.IGNORECASE)
                      for child in node))
            if sort:
                assert index==len(select)-1,(name,'排序后出现动态节点')
                assert re.fullmatch(r'\s*LIMIT\s*#\{[^}]+\}\s+OFFSET\s*#\{[^}]+\}\s*',
                                    node.tail or '',re.IGNORECASE),(name,'无法识别分页')
                break
            if node.tag=='include':
                includes.append(node.get('refid'))
            child=copy.deepcopy(node)
            child.tail=None
            pieces.append(ET.tostring(child,encoding='unicode'))
            pieces.append(node.tail or '')
        # 必须直接引用同一完整过滤片段；嵌入条件分支不能证明始终执行。
        assert len(includes)==1 and includes[0] in fragments,(name,includes)
        return includes[0],''.join(''.join(pieces).split())

    assert complete_filter('search',allow_sort=True)==complete_filter('count',allow_sort=False),'公共商品 SELECT 与 COUNT 的完整过滤不一致'
    assert complete_filter('searchManaged',allow_sort=True)==complete_filter('countManaged',allow_sort=False),'商户商品 SELECT 与 COUNT 的完整过滤不一致'
    assert predicate('search')==predicate('count'),'公共商品 SELECT 与 COUNT 的 q 条件不一致'
    assert predicate('searchManaged')==predicate('countManaged'),'商户商品 SELECT 与 COUNT 的 q 条件不一致'
    assert 'm.name' in predicate('search'),'公开搜索未匹配商户名'
    assert 's.status' in predicate('search'),'公开搜索应屏蔽不再激活的 SKU'

# SKU 分批由 CatalogPageSkuBatchTest 经生产 Controller 和查询 Case 验证；
# 上下文切换与旧请求防护由 ui_fix_regression.py 的浏览器行为断言验证。
# 不再绑定变量名、空白或具体循环写法，也不在 Python 重写 Java 算法。
if __name__=='__main__':
    verify_mapper(mapper)
    print('[PASS] SDD-04 Mapper 搜索/COUNT 结构一致；行为回归由 Maven/Chromium 执行')
