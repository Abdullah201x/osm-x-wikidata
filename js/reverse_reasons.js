/**
 * Arabic wording for the Reverse QA reasons.
 *
 * pipeline/reverse_matcher.py, osm_gaps.py, brand_links.py and place_links.py write the reasons as fixed English sentences into the
 * datasets. Each pattern here matches one of them; keep the two files in step. A sentence
 * that is not listed is returned unchanged, so nothing is ever hidden.
 */
const ReverseReasons = (() => {
  // [English pattern, Arabic sentence]; $1, $2 are the captured values
  const AR = [
    // Broken tags
    [/^Tag value '(.*)' does not match canonical QID pattern$/s, "قيمة الوسم «$1» ليست رمز QID صحيحاً"],
    [/^Wikidata entity (\S+) does not exist or has been deleted$/, "عنصر ويكي بيانات $1 غير موجود أو محذوف"],
    [/^Wikidata entity (\S+) redirects to (\S+)$/, "عنصر ويكي بيانات $1 محوَّل إلى $2"],
    [/^Entity is a human \(Q5\); physical object should link via name:etymology:wikidata or subject:wikidata$/, "العنصر شخص (Q5)؛ يُربط المعلم به عبر name:etymology:wikidata أو subject:wikidata"],
    [/^Entity is a human \(Q5\); physical object should link via name:etymology:wikidata, subject:wikidata or buried:wikidata$/, "العنصر شخص (Q5)؛ يُربط المعلم به عبر name:etymology:wikidata أو subject:wikidata أو buried:wikidata"],
    [/^Entity is a brand\/chain class; branch POI should use brand:wikidata or operator:wikidata$/, "العنصر علامة تجارية أو سلسلة؛ يُستخدم للفرع brand:wikidata أو operator:wikidata"],
    [/^Entity is a biological taxon \(Q16521\); use species:wikidata instead of wikidata$/, "العنصر نوع من الكائنات الحية (Q16521)؛ استخدم species:wikidata بدلاً من wikidata"],
    [/^Entity is a non-physical class \(disambiguation page, event, list, or category\)$/, "العنصر ليس معلماً على الأرض (صفحة توضيح أو حدث أو قائمة أو تصنيف)"],
    // Conflicts
    [/^Wikidata (P\d+) already points to (\S+) \(stale element no longer exists in OSM\)$/, "الخاصية $1 في ويكي بيانات تشير إلى $2، وهو عنصر لم يعد موجوداً في OSM"],
    [/^Wikidata (P\d+) already points to (\S+) \(element not found in the regional OSM extract\)$/, "الخاصية $1 في ويكي بيانات تشير إلى $2، وهو عنصر غير موجود في بيانات OSM المحمّلة للمنطقة"],
    [/^Wikidata (P\d+) already points to (\S+) \(both exist in OSM\)$/, "الخاصية $1 في ويكي بيانات تشير إلى $2، والعنصران موجودان في OSM"],
    [/^QID is shared between a node and way representation within 150m \(canonical: (\S+)\)$/, "رمز QID نفسه على نقطة ومسار ضمن 150 م (العنصر الأساسي: $1)"],
    [/^QID is shared by (\d+) separate, distant OSM objects \(likely a parent governorate\/region QID mis-tagged on child features\)$/, "رمز QID نفسه على عناصر متباعدة في OSM (العدد: $1)؛ يُرجَّح أنه رمز المحافظة أو المنطقة وُضع خطأً على معالم تابعة لها"],
    [/^QID is shared by (\d+) OSM objects; check which one the Wikidata item describes$/, "رمز QID نفسه على أكثر من عنصر في OSM (العدد: $1)؛ تحقق أيها يصفه عنصر ويكي بيانات"],
    // Gaps
    [/^Wikidata lacks coordinate location \(P625\)$/, "لا توجد إحداثيات (P625) في ويكي بيانات"],
    [/^Wikidata lacks Arabic label \(name_ar\)$/, "لا توجد تسمية عربية في ويكي بيانات"],
    // Optional queues
    [/^The linked Wikidata item has names this element lacks$/, "في عنصر ويكي بيانات المرتبط أسماء ناقصة في هذا المعلم"],
    [/^No similar Wikidata item within (\d+) km$/, "لا يوجد عنصر مشابه في ويكي بيانات ضمن $1 كم"],
    // Brands
    [/^The Name Suggestion Index lists this name as (.*)$/s, "هذا الاسم مسجّل في Name Suggestion Index باسم $1"],
    [/^Only the first words of the name are the brand$/, "الكلمات الأولى فقط من الاسم هي اسم العلامة التجارية"],
    [/^The current (\S+) is (.*)$/s, "قيمة $1 الحالية هي $2"],
    [/^The index has replaced the current item$/, "استبدل الفهرس العنصر الحالي"],
    // Places
    [/^Another place with this name is (\d+) m away: (\S+) \(place=(\S+)\)$/, "مكان آخر بالاسم نفسه على بعد $1 م: $2 (place=$3)"],
    [/^The two are linked to different items: (\S+) and (\S+)$/, "المكانان مرتبطان بعنصرين مختلفين: $1 و$2"],
    [/^Only (\S+) is linked to an item: (\S+)$/, "$1 وحده مرتبط بعنصر: $2"],
    [/^This place is the label of the boundary (\S+), which is linked to (\S+)$/, "هذا المكان هو تسمية الحدود $1 المرتبطة بالعنصر $2"],
    // Confidence
    [/^Exact name match \(including Arabic\/English or serial normalization\)$/, "تطابق تام في الاسم (بعد توحيد الكتابة العربية والإنجليزية والأرقام)"],
    [/^Strong name match \((\d+)% similarity\)$/, "تطابق قوي في الاسم (تشابه $1%)"],
    [/^Moderate name match \((\d+)% similarity\)$/, "تطابق متوسط في الاسم (تشابه $1%)"],
    [/^Partial name\/consonant overlap$/, "تشابه جزئي في الاسم أو حروفه"],
    [/^Immediate proximity \(([\d.]+)m\)$/, "الموقع نفسه تقريباً ($1 م)"],
    [/^Close proximity \(([\d.]+)m\)$/, "قريب جداً ($1 م)"],
    [/^Nearby proximity \(([\d.]+)m\)$/, "قريب ($1 م)"],
    [/^Area proximity \(([\d.]+)m\)$/, "في المنطقة نفسها ($1 م)"],
    [/^Proximity penalty: coordinates differ by ([\d.]+)km$/, "خُفّضت الدقة: الإحداثيات متباعدة بمقدار $1 كم"],
    [/^Coordinates absent on one side \(evaluation based on name & ontology\)$/, "الإحداثيات ناقصة في أحد الطرفين (التقييم حسب الاسم والنوع)"],
    [/^1-to-1 unique tag match in OSM$/, "رمز QID مستخدم على عنصر واحد فقط في OSM"],
    [/^Class matches recognized GCC ontology$/, "النوع من الأنواع المعروفة لمعالم الخليج"],
  ];

  function localize(text, lang) {
    if (lang !== "ar" || typeof text !== "string") return text;
    for (const [pattern, arabic] of AR) {
      if (pattern.test(text)) return text.replace(pattern, arabic);
    }
    return text;
  }

  return { localize };
})();

window.ReverseReasons = ReverseReasons;
